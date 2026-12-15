import { useState } from "react";
import { Text, View, Pressable } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import {
  type Action,
  type Contract,
  type ContractFields,
  type ContractKind,
  type RepoState,
  type SharedBase,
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
type EvidenceRow = {
  id?: string;
  text: string;
  noopFails: boolean;
  kind?: "deliverable" | "measure";
};
const kindLabel = (k?: "deliverable" | "measure") =>
  k === "deliverable" ? "产出要求" : "验收度量";
type Form = {
  track: string;
  kind: ContractKind;
  goal: string;
  boundary: string;
  evidence: EvidenceRow[];
  redLines: string;
  tier: Tier;
  reviewer: string;
};

type BaseForm = {
  baseId: string;
  title: string;
  location: string;
  usage: string;
  digest: string;
};

const CONTRACT_KINDS: { value: ContractKind; label: string; hint: string }[] = [
  { value: "delivery", label: "工程交付", hint: "须达成目标与全部验收度量才算通过" },
  {
    value: "study",
    label: "探索证伪",
    hint: "证实或推翻原假设同等算成；只验口径对称、零泄露、对照完整与结论克制",
  },
];

const TIERS: { value: Tier; label: string; hint: string }[] = [
  { value: "low", label: "低", hint: "只验目标与红线，其余都是观察项" },
  { value: "mid", label: "中", hint: "验目标、声称、边界内缺陷、红线" },
  { value: "high", label: "高", hint: "同上，并允许对抗性挑战" },
];

function toForm(track: string, f: ContractFields | null): Form {
  return {
    track,
    kind: f?.kind ?? "delivery",
    goal: f?.goal ?? "",
    boundary: f?.boundary ?? "",
    evidence: f?.evidence.length
      ? f.evidence.map((e) => ({ ...e }))
      : [{ text: "", noopFails: true }],
    redLines: f?.redLines.join("\n") ?? "",
    tier: f?.tier ?? "mid",
    reviewer: f?.reviewer ?? "",
  };
}

function fromForm(form: Form) {
  return {
    kind: form.kind,
    goal: form.goal,
    boundary: form.boundary,
    evidence: form.evidence
      .filter((e) => e.text.trim())
      .map((e) => ({
        id: e.id,
        text: e.text.trim(),
        noopFails: e.noopFails,
        kind: e.kind ?? ("measure" as const),
      })),
    redLines: form.redLines
      .split("\n")
      .map((r) => r.trim())
      .filter(Boolean),
    tier: form.tier,
    reviewer: form.reviewer.trim(),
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
  const blockingDetails = v.findings.filter(
    (f) => f.blocking && Boolean(f.detail.trim() || f.reach.trim() || f.suggestion.trim()),
  );
  const observations = v.findings.filter((f) => !f.blocking);
  const claimDisputed = v.findings.some((f) => f.blocking && f.threatens === "claim");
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
        {claimDisputed && (
          <Pill
            label="报告结论失真"
            color={colors.statusDanger}
            backgroundColor={colors.surface0}
            borderColor={colors.statusDanger}
          />
        )}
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
      {blockingDetails.map((f, i) => (
        <View key={i} style={{ gap: 2, paddingLeft: 8 }}>
          <Text style={{ color, fontSize: 12, fontWeight: "600" }}>
            ▸ ［{f.threatens}］{f.title}
          </Text>
          {f.detail.trim() !== "" && <Label colors={colors} text={`详情：${f.detail}`} />}
          {f.reach.trim() !== "" && <Label colors={colors} text={`影响：${f.reach}`} />}
          {f.suggestion.trim() !== "" && <Label colors={colors} text={`建议：${f.suggestion}`} />}
        </View>
      ))}
      {v.summary !== "" && <Label colors={colors} text={`审查者说明：${v.summary}`} />}
      {observations.length > 0 && (
        <View style={{ gap: 2 }}>
          <Label
            colors={colors}
            text={`观察项 ${observations.length} 条（未关联契约，不构成阻断）：`}
          />
          {observations.map((f, i) => (
            <Label
              key={i}
              colors={colors}
              text={
                `  - ${f.title}` +
                (f.detail.trim() ? `｜${f.detail.trim()}` : "") +
                (f.suggestion.trim() ? `（建议：${f.suggestion.trim()}）` : "")
              }
            />
          ))}
        </View>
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

function RepoLine({ repo, colors }: { repo: RepoState; colors: Colors }) {
  const problems = [
    repo.error && `检查失败：${repo.error}`,
    repo.behind > 0 && `落后 ${repo.defaultBranch} ${repo.behind} 个提交`,
    repo.dirty > 0 && `${repo.dirty} 处未提交改动`,
    repo.ahead > 0 && `${repo.ahead} 个提交未推送`,
  ].filter(Boolean) as string[];
  const blocked = Boolean(repo.syncBlocked);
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
            ? repo.syncBlocked + "。"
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
        {f?.kind === "study" && (
          <Pill
            label="探索证伪"
            color={colors.accent}
            backgroundColor={colors.surface0}
            borderColor={colors.accent}
          />
        )}
        {contract.autoLocked && contract.locked && (
          <Pill
            label="自动锁定"
            color={colors.foregroundMuted}
            backgroundColor={colors.surface0}
            borderColor={colors.border}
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
              text={`${e.id} ［${kindLabel(e.kind)}］ ${e.text}${e.noopFails ? "  （什么都不改时不成立）" : ""}`}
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
          {draft.kind === "study" && (
            <Label colors={colors} text="类型：探索证伪（证实或推翻原假设同等算成）" />
          )}
          <Body colors={colors} text={`目标：${draft.goal || "（空）"}`} />
          <Body colors={colors} text={`使用边界：${draft.boundary || "（空）"}`} />
          {draft.evidence.map((e) => (
            <Body
              key={e.id}
              colors={colors}
              text={`${e.id} ［${kindLabel(e.kind)}］ ${e.text}${e.noopFails ? "  （什么都不改时不成立）" : ""}`}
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
        {f && !draft && (
          <ActionButton
            compact
            icon="Archive"
            label="归档"
            variant="ghost"
            colors={colors}
            disabled={busy}
            onPress={() =>
              void run({ op: "archive_contract", track: contract.track }, "契约已归档")
            }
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
            label="审查模型（留空则用契约里写的，其次是设置里的默认审查模型）"
            placeholder="例如 codex/gpt-5.4"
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
      <View style={{ gap: 6 }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
          契约类型 — 这条轨道是交付上线还是检验假设
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {CONTRACT_KINDS.map((k) => (
            <ActionButton
              key={k.value}
              compact
              label={k.label}
              variant={form.kind === k.value ? "primary" : "secondary"}
              colors={colors}
              onPress={() => setForm({ ...form, kind: k.value })}
            />
          ))}
        </View>
        <Label
          colors={colors}
          text={CONTRACT_KINDS.find((k) => k.value === form.kind)!.hint}
        />
      </View>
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
            <View style={{ flexDirection: "row", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
              <Check
                on={e.kind === "deliverable"}
                label="产出要求（交给 Worker；不勾则只由审查者度量）"
                onPress={() =>
                  setEvidence(i, { kind: e.kind === "deliverable" ? "measure" : "deliverable" })
                }
                colors={colors}
              />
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
      <FormField
        label="审查模型 — 这条轨道由谁验收（可留空）"
        placeholder="例如 codex/gpt-5.4；留空则验收时再选，或用设置里的默认审查模型"
        value={form.reviewer}
        onChangeText={(reviewer) => setForm({ ...form, reviewer })}
        colors={colors}
      />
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

function BaseBadge({ b, colors }: { b: SharedBase; colors: Colors }) {
  const verified = b.basis?.startsWith("verdict:");
  const byUser = b.basis === "user";
  const color = verified
    ? colors.statusSuccess
    : byUser
      ? colors.accent
      : colors.foregroundMuted;
  return (
    <Pill
      label={verified ? "已独立验真" : byUser ? "用户锁定" : "大管家登记"}
      color={color}
      backgroundColor={colors.surface0}
      borderColor={verified || byUser ? color : colors.border}
    />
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
  const [baseForm, setBaseForm] = useState<BaseForm | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const live = s.contracts.filter((c) => !c.archivedAtUtc);
  const archived = s.contracts.filter((c) => c.archivedAtUtc);
  const activeBases = s.bases.filter((b) => b.status === "active");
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
  async function saveBase() {
    if (!baseForm) return;
    const ok = await run(
      {
        op: "manage_base",
        data: {
          action: "set",
          baseId: baseForm.baseId.trim(),
          title: baseForm.title.trim(),
          location: baseForm.location.trim(),
          usage: baseForm.usage.trim(),
          ...(baseForm.digest.trim() ? { digest: baseForm.digest.trim() } : {}),
        },
      },
      "共享只读基座已锁定",
    );
    if (ok) setBaseForm(null);
  }
  return (
    <SectionCard
      icon="FileCheck"
      title="意图契约与判决"
      count={live.length}
      colors={colors}
      action={
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <ActionButton
            compact
            icon={s.autoLock ? "LockOpen" : "Lock"}
            label={s.autoLock ? "自动锁定：开" : "自动锁定：关"}
            variant={s.autoLock ? "primary" : "secondary"}
            colors={colors}
            disabled={busy}
            onPress={() =>
              void run(
                { op: "set_auto_lock", on: !s.autoLock },
                s.autoLock
                  ? "已关闭自动锁定：契约需要你输入 /lock 才生效"
                  : "已开启自动锁定：大管家起草的契约立即生效，验收未通过后的修订仍需你确认",
              )
            }
          />
          <ActionButton
            compact
            icon="Database"
            label="共享基座"
            colors={colors}
            disabled={busy || baseForm !== null}
            onPress={() =>
              setBaseForm({
                baseId: "",
                title: "",
                location: "",
                usage: "",
                digest: "",
              })
            }
          />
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
        </View>
      }
    >
      {s.repo && <RepoLine repo={s.repo} colors={colors} />}
      {(activeBases.length > 0 || baseForm !== null) && (
        <ItemCard colors={colors} accentColor={colors.accent}>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
            共享只读基座（{activeBases.length}）
          </Text>
          <Label
            colors={colors}
            text="自动下发给所有 Worker 与独立审查者只读复用，并拦截覆盖该路径的写租约，防止各分支重复造轮子或口径漂移。"
          />
          {activeBases.map((b) => (
            <View
              key={b.baseId}
              style={{
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                gap: 4,
              }}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {b.baseId} · {b.title}
                </Text>
                <BaseBadge b={b} colors={colors} />
              </View>
              <Label
                colors={colors}
                text={`位置：${b.location}${b.digest ? ` · 校验 ${b.digest}` : ""}`}
              />
              <Body colors={colors} text={b.usage} />
              <View style={{ flexDirection: "row", gap: 8 }}>
                <ActionButton
                  compact
                  label="编辑"
                  variant="secondary"
                  colors={colors}
                  disabled={busy}
                  onPress={() =>
                    setBaseForm({
                      baseId: b.baseId,
                      title: b.title,
                      location: b.location,
                      usage: b.usage,
                      digest: b.digest,
                    })
                  }
                />
                <ActionButton
                  compact
                  label="归档"
                  variant="ghost"
                  colors={colors}
                  disabled={busy}
                  onPress={() =>
                    void run(
                      { op: "manage_base", data: { action: "archive", baseId: b.baseId } },
                      "共享基座已归档",
                    )
                  }
                />
              </View>
            </View>
          ))}
          {baseForm && (
            <View style={{ gap: 8 }}>
              <FormField
                label="基座编号（baseId）"
                placeholder="例如 due-15m-snapshot / rtb-heat-eval-v1"
                value={baseForm.baseId}
                onChangeText={(baseId) => setBaseForm({ ...baseForm, baseId })}
                colors={colors}
              />
              <FormField
                label="名称"
                placeholder="例如 入池 +15m 对称快照底表与统一评测靶场"
                value={baseForm.title}
                onChangeText={(title) => setBaseForm({ ...baseForm, title })}
                colors={colors}
              />
              <FormField
                label="路径或 commit:路径"
                placeholder="例如 .work/heat_v4/due.parquet 或 00bb2e4:evals/harness.py"
                value={baseForm.location}
                onChangeText={(location) => setBaseForm({ ...baseForm, location })}
                colors={colors}
              />
              <FormField
                label="复用规范（告诉 Worker 复用什么、不要重复重建什么）"
                placeholder="例如 直接只读加载并输出全臂对比表，禁止各分支重复从原始日志重建快照"
                value={baseForm.usage}
                onChangeText={(usage) => setBaseForm({ ...baseForm, usage })}
                colors={colors}
                multiline
              />
              <FormField
                label="校验哈希 / 提交（可选，项目内文件或 commit:路径会自动填充）"
                placeholder="SHA-256 或 commit SHA"
                value={baseForm.digest}
                onChangeText={(digest) => setBaseForm({ ...baseForm, digest })}
                colors={colors}
              />
              <View style={{ flexDirection: "row", gap: 8 }}>
                <ActionButton
                  compact
                  label="锁定基座"
                  variant="primary"
                  colors={colors}
                  disabled={
                    busy ||
                    !baseForm.baseId.trim() ||
                    !baseForm.title.trim() ||
                    !baseForm.location.trim() ||
                    !baseForm.usage.trim()
                  }
                  onPress={() => void saveBase()}
                />
                <ActionButton
                  compact
                  label="取消"
                  variant="ghost"
                  colors={colors}
                  onPress={() => setBaseForm(null)}
                />
              </View>
            </View>
          )}
        </ItemCard>
      )}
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
      {live.length === 0 && !form && archived.length === 0 && (
        <EmptyBox
          colors={colors}
          text="还没有意图契约。"
          hint="契约由你填写并锁定：目标、使用边界、成功证据、红线、档位。大管家只能起草；锁定后，验收只对照这五项，判决原文直接显示在这里。"
        />
      )}
      {live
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
      {archived.length > 0 && (
        <ItemCard colors={colors}>
          <ActionButton
            compact
            icon={showArchived ? "ChevronUp" : "ChevronDown"}
            label={`已归档 ${archived.length} 份（不再占用大管家上下文）`}
            variant="ghost"
            colors={colors}
            onPress={() => setShowArchived(!showArchived)}
          />
          {showArchived &&
            archived.map((c) => {
              const last = s.verdicts.filter((v) => v.track === c.track).at(-1);
              return (
                <View
                  key={c.track}
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}
                >
                  <View style={{ flex: 1, minWidth: 160 }}>
                    <Label
                      colors={colors}
                      text={`${c.track} · 第 ${c.revision} 版 · ${last ? last.overall : "无判决"} · ${(c.archivedAtUtc ?? "").slice(0, 10)}`}
                    />
                    {c.locked && <Body colors={colors} text={c.locked.goal} />}
                  </View>
                  <ActionButton
                    compact
                    label="恢复"
                    variant="secondary"
                    colors={colors}
                    disabled={busy}
                    onPress={() =>
                      void run({ op: "unarchive_contract", track: c.track }, "契约已恢复")
                    }
                  />
                </View>
              );
            })}
        </ItemCard>
      )}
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
