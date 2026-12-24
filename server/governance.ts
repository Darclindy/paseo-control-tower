import { randomUUID } from "node:crypto";
import type {
  Config,
  Contract,
  ContractFields,
  ScheduleFinding,
  ScheduleVerdict,
  SharedBase,
  State,
  Threat,
  Verdict,
} from "../shared/contracts";

// Governance rules that separate the three posts:
//   the user owns the intent contract (goal / boundary / evidence / red lines / tier),
//   reviewers own verdicts, the Chief owns neither.
// Everything here is pure so it can be tested without a daemon.

export const MAX_VERDICTS = 60;

/** Same finding, reworded numbers or punctuation aside. */
export function fingerprint(f: { category?: string; title: string }) {
  return (
    (f.category ?? "") +
    "|" +
    f.title
      .toLowerCase()
      .replace(/[0-9]+([.,:][0-9]+)*%?/g, "#")
      .replace(/[\s\p{P}\p{S}]+/gu, "")
  );
}

/** The title alone, for matching what a reporter calls a known finding. */
export function titleKey(title: string) {
  return fingerprint({ title }).slice(1);
}

const CONFIDENCE = { confident: "较确定", signs: "有迹象", guess: "仅猜测" } as const;

/** An insight in the four parts the user reads, wherever it is shown. */
export function insightText(i: {
  headline: string;
  observed: string;
  implication: string;
  suggestion: string;
  confidence: keyof typeof CONFIDENCE;
}) {
  return [
    `💡 ${i.headline}`,
    `看到了什么：${i.observed}`,
    `如果属实：${i.implication}`,
    `建议考虑：${i.suggestion}（把握程度：${CONFIDENCE[i.confidence]}）`,
  ].join("\n");
}

export type Seen = Record<
  string,
  {
    firstSeenUtc: string;
    lastRunId: string | null;
    runs: number;
    title?: string;
    category?: string;
    lastSeenUtc?: string;
    status?: "open" | "closed" | "dismissed";
    evidence?: string;
    closedAtUtc?: string;
    reopened?: number;
  }
>;

/**
 * Stamps each finding with how many earlier runs already reported it, so "new this
 * round" is decided by the ledger the plugin keeps, not by the reporter or the Chief.
 */
export function dedupeFindings<T extends { category?: string; title: string }>(
  seen: Seen | undefined,
  findings: T[],
  runId: string | null,
  now: string,
): { findings: (T & { repeat: number; reopened?: boolean; status?: "dismissed" })[]; seen: Seen } {
  const next: Seen = { ...(seen ?? {}) };
  const label = { title: "", category: "" };
  const out = findings.map((f) => {
    const key = fingerprint(f);
    const prev = next[key];
    label.title = f.title;
    label.category = f.category ?? "general";
    if (!prev) {
      next[key] = { firstSeenUtc: now, lastRunId: runId, runs: 1, ...label, lastSeenUtc: now, status: "open" };
      return { ...f, repeat: 0 };
    }
    // The user said they will not act on it: recorded, never raised again.
    const dismissed = prev.status === "dismissed" ? { status: "dismissed" as const } : {};
    // The same run reported twice (tool + parsed output) is not a repeat.
    if (runId && prev.lastRunId === runId)
      return { ...f, ...dismissed, repeat: prev.runs - 1 };
    // Closed in the ledger and back again: that is news, whatever the run count says.
    const reopened = prev.status === "closed";
    next[key] = {
      ...prev,
      ...label,
      // Keep the wording the ledger already shows to patrols, so the title stays stable.
      title: prev.title ?? f.title,
      lastRunId: runId,
      runs: prev.runs + 1,
      lastSeenUtc: now,
      status: prev.status === "dismissed" ? "dismissed" : "open",
      ...(reopened ? { reopened: (prev.reopened ?? 0) + 1 } : {}),
    };
    return { ...f, ...dismissed, repeat: prev.runs, ...(reopened ? { reopened: true } : {}) };
  });
  const keys = Object.keys(next);
  if (keys.length > 300)
    for (const k of keys
      .sort((a, b) => next[a].firstSeenUtc.localeCompare(next[b].firstSeenUtc))
      .slice(0, keys.length - 300))
      delete next[k];
  return { findings: out, seen: next };
}

/** A repeated finding wakes the Chief again only when it has persisted this many runs. */
export const REPEAT_ESCALATIONS = [3, 10];
export function worthWaking(
  findings: { repeat?: number; reopened?: boolean; status?: string }[],
) {
  return findings.some(
    (f) =>
      f.status !== "dismissed" &&
      (!f.repeat || f.reopened || REPEAT_ESCALATIONS.includes(f.repeat)),
  );
}

/** Tools a Chief past the hard handoff limit may still use: wind down, nothing new. */
export const HANDOFF_ONLY_OPS = ["get_status", "close_worker"];

type FieldsInput = {
  kind?: ContractFields["kind"];
  goal: string;
  boundary: string;
  evidence: {
    id?: string;
    text: string;
    noopFails?: boolean;
    kind?: "deliverable" | "measure";
  }[];
  redLines: string[];
  reviewer?: string;
};

export function normalizeFields(
  input: FieldsInput,
  opts?: { defaultNoopForAgent?: boolean },
): ContractFields {
  const used = new Set<string>();
  const allUnset =
    Boolean(opts?.defaultNoopForAgent) &&
    input.evidence.length > 0 &&
    input.evidence.every((e) => e.noopFails === undefined);
  const autoNoopIdx = allUnset
    ? Math.max(
        0,
        input.evidence.findIndex((e) => (e.kind ?? "measure") !== "deliverable"),
      )
    : -1;
  const evidence = input.evidence.map((e, idx) => {
    let id = (e.id ?? "").trim() || `E${idx + 1}`;
    while (used.has(id)) id = `${id}-${idx + 1}`;
    used.add(id);
    // Unmarked evidence is treated as a measure: the Worker is only handed what someone
    // deliberately said it has to produce.
    return {
      id,
      text: e.text.trim(),
      noopFails: idx === autoNoopIdx ? true : Boolean(e.noopFails),
      kind: e.kind ?? ("measure" as const),
    };
  });
  return {
    kind: input.kind ?? "delivery",
    goal: input.goal.trim(),
    boundary: input.boundary.trim(),
    evidence,
    redLines: input.redLines.map((r) => r.trim()).filter(Boolean),
    reviewer: (input.reviewer ?? "").trim(),
  };
}

export function activeBases(s: Pick<State, "bases">) {
  return (s.bases ?? []).filter((b) => b.status === "active");
}

function baseTag(b: SharedBase) {
  return b.basis?.startsWith("verdict:")
    ? "［已独立验真］"
    : b.basis === "user"
      ? "［用户锁定］"
      : "";
}

export function basesText(
  bases: SharedBase[] | undefined,
  audience: "worker" | "reviewer",
): string[] {
  const active = (bases ?? []).filter((b) => b.status === "active");
  if (!active.length) return [];
  const rows = active.map(
    (b) =>
      `  - ${b.baseId}（${b.title}）${baseTag(b)}：${b.location}${b.digest ? `［校验 ${b.digest}］` : ""} — ${b.usage}`,
  );
  return audience === "worker"
    ? [
        "",
        "【项目共享只读基座（直接只读复用，严禁修改或重复造轮子）】",
        ...rows,
      ]
    : [
        "",
        "【项目共享只读基座（审查参照）】",
        "下列底表、评测靶场或基准产物已在总控台登记供各轨道只读共用；不在当前独立检出内的只读路径可直接按位置读取，同时请核对交付物是否按要求复用了统一基座而非私自改口径：",
        ...rows,
      ];
}

export function hasDisputedClaims(v: Pick<Verdict, "findings">) {
  return v.findings.some((f) => f.blocking && f.threatens === "claim");
}

function hasFindingExtra(f: Verdict["findings"][number]) {
  return Boolean(f.detail.trim() || f.reach.trim() || f.suggestion.trim());
}

function formatFinding(f: Verdict["findings"][number], prefix: string): string[] {
  return [
    `${prefix}${f.title}`,
    f.detail.trim() ? `  详情：${f.detail.trim()}` : "",
    f.reach.trim() ? `  影响：${f.reach.trim()}` : "",
    f.suggestion.trim() ? `  建议：${f.suggestion.trim()}` : "",
  ].filter(Boolean);
}

function findOrCreate(s: State, track: string): Contract {
  let c = s.contracts.find((x) => x.track === track);
  if (!c) {
    c = {
      track,
      draft: null,
      draftBy: null,
      draftNote: "",
      locked: null,
      revision: 0,
      lockedAtUtc: null,
      postFailRevision: false,
      autoLocked: false,
      attempts: 0,
      failStreak: 0,
      halted: false,
      resumedAtUtc: null,
      scopedResetAfterWorkerId: null,
      archivedAtUtc: null,
      history: [],
    };
    s.contracts.push(c);
  }
  return c;
}

/** Contracts still in play: the only ones a Chief or Worker is shown. */
export function liveContracts(s: State) {
  return s.contracts.filter((c) => !c.archivedAtUtc);
}

export function contractOf(s: State, track: string) {
  return s.contracts.find((x) => x.track === track) ?? null;
}

/** Anyone allowed to draft (Chief or user) writes the draft; the locked text is untouched. */
export function setDraft(
  s: State,
  track: string,
  fields: FieldsInput,
  by: string,
  note = "",
) {
  const c = findOrCreate(s, track);
  c.draft = normalizeFields(fields, { defaultNoopForAgent: by !== "user" });
  c.draftBy = by;
  c.draftNote = note;
  return c;
}

/** Why a draft cannot be locked yet; empty when it can. */
export function lockBlockers(f: ContractFields | null): string[] {
  if (!f) return ["没有待锁定的草稿"];
  const out: string[] = [];
  if (!f.goal) out.push("目标为空");
  if (!f.boundary) out.push("使用边界为空（谁用、怎么用、什么输入）");
  if (!f.evidence.length) out.push("至少需要一条成功证据");
  else if (!f.evidence.some((e) => e.noopFails))
    out.push(
      "至少一条成功证据需标记为「什么都不改时不成立」，否则空改动也能通过",
    );
  return out;
}

/** User-only. Moves the draft into force and records what it replaced. */
export function lockContract(
  s: State,
  track: string,
  now: string,
  reason = "",
) {
  const c = contractOf(s, track);
  if (!c) throw Error("未知契约轨道：" + track);
  if (!c.draft)
    throw Error("这条轨道没有待生效的草稿（可能已经生效，或已被丢弃）");
  const blockers = lockBlockers(c.draft);
  if (blockers.length) throw Error("契约无法锁定：" + blockers.join("；"));
  const afterFail = c.failStreak > 0;
  if (c.locked)
    c.history.push({
      revision: c.revision,
      lockedAtUtc: c.lockedAtUtc,
      replacedAtUtc: now,
      afterFail,
      reason,
      fields: c.locked,
    });
  c.locked = c.draft;
  c.draft = null;
  c.draftBy = null;
  c.draftNote = "";
  c.revision += 1;
  c.lockedAtUtc = now;
  c.postFailRevision = afterFail;
  c.autoLocked = false;
  // A newly locked revision starts with zero acceptance attempts on this version,
  // and re-locking is the user's review of a failing streak so dispatch may resume.
  c.attempts = 0;
  c.failStreak = 0;
  c.halted = false;
  c.resumedAtUtc = null;
  c.scopedResetAfterWorkerId =
    s.workers.filter((w) => w.track === track).at(-1)?.workerId ?? null;
  // A new revision reopens a finished track.
  c.archivedAtUtc = null;
  return c;
}

/** A track with a contract can only be worked on once the user locked it and it is not halted. */
export function assertDispatchAllowed(s: State, track: string, cfg: Config) {
  const c = contractOf(s, track);
  if (!c) {
    if (cfg.requireContract)
      throw Error(
        `轨道「${track}」还没有意图契约：请先用 ct_draft_contract 起草，由用户在总控台锁定后再派单`,
      );
    return;
  }
  if (c.archivedAtUtc) {
    if (cfg.requireContract)
      throw Error(
        `轨道「${track}」已验收归档：新的工作请用 ct_draft_contract 起草新一版契约，由用户锁定后再派单`,
      );
    return;
  }
  if (c.halted)
    throw Error(
      `轨道「${track}」已连续 ${c.failStreak} 次未通过验收，派单已暂停：需要用户在总控台的契约卡片上点「原契约继续」（不必修改契约），或修订后重新锁定`,
    );
  if (!c.locked)
    throw Error(
      `轨道「${track}」的契约仍是草稿：只有用户能在总控台锁定，锁定前不能派单`,
    );
}

/**
 * A finding may block only when it names the contract clause it threatens and,
 * unless it is a red line, who reaches it and how. Everything else is an observation.
 */
export function isBlockingFinding(threatens: Threat | undefined, reach = "") {
  if (!threatens || threatens === "none") return false;
  if (threatens === "redline") return true;
  return reach.trim().length > 0;
}

/**
 * Applied to patrol reports once the project has a locked contract: findings are
 * classified, and a WARNING/CRITICAL with nothing blocking is recorded as WATCH.
 */
export function classifyReport(
  hasLockedContract: boolean,
  verdict: ScheduleVerdict,
  findings: ScheduleFinding[],
): {
  verdict: ScheduleVerdict;
  rawVerdict: ScheduleVerdict | null;
  findings: ScheduleFinding[];
  blockingCount: number;
} {
  if (!hasLockedContract)
    return { verdict, rawVerdict: null, findings, blockingCount: 0 };
  const classified = findings.map((f) => ({
    ...f,
    blocking: isBlockingFinding(f.threatens, f.reach),
  }));
  const blockingCount = classified.filter((f) => f.blocking).length;
  const escalated = verdict === "WARNING" || verdict === "CRITICAL";
  if (escalated && blockingCount === 0)
    return {
      verdict: "WATCH",
      rawVerdict: verdict,
      findings: classified,
      blockingCount,
    };
  return { verdict, rawVerdict: null, findings: classified, blockingCount };
}

export interface VerdictInput {
  track: string;
  commit?: string;
  worktree?: string;
  note?: string;
  criteria: {
    evidenceId: string;
    result: "pass" | "fail" | "not_tested";
    measured: string;
    baseline: string;
  }[];
  redLinesBroken: string[];
  findings: {
    title: string;
    detail: string;
    suggestion: string;
    threatens: Threat;
    reach: string;
  }[];
  summary: string;
}

/** provider/model → provider, so "codex/gpt-x" and "codex" compare equal. */
/** The permission mode in which a provider runs without stopping to ask. */
/**
 * The mode a reviewer is created in. "" and "unattended" both mean the provider's
 * no-prompt mode; "default" leaves the choice to the provider; anything else is a mode name.
 */
export function reviewerMode(setting: string, provider: string) {
  const v = setting.trim();
  if (!v || v.toLowerCase() === "unattended") return unattendedMode(provider);
  if (v.toLowerCase() === "default") return undefined;
  return v;
}

export function unattendedMode(provider: string) {
  return provider.split("/")[0].trim().toLowerCase() === "claude"
    ? "bypassPermissions"
    : "full-access";
}

export function providerFamily(p: string | null | undefined) {
  return (p ?? "").split("/")[0].trim().toLowerCase();
}

/**
 * Providers whose runtime adapter does not expose dynamic plugin tools (`agent.open.before`
 * `request.tools`, such as `ct_submit_verdict` or `ct_handoff_to_chief`) or unattended review modes.
 */
export const UNSUPPORTED_REVIEWER_FAMILIES = new Set(["opencode", "pi"]);
export const PREFERRED_TOOL_FAMILIES = ["antigravity", "claude", "codex"] as const;

export function isUnsupportedReviewerProvider(p: string | null | undefined): boolean {
  return UNSUPPORTED_REVIEWER_FAMILIES.has(providerFamily(p));
}

export function rankToolCapableProviders<
  T extends {
    provider: string;
    modes?: readonly { id: string; isUnattended?: boolean }[];
  },
>(entries: readonly T[]): T[] {
  const score = (e: T) => {
    const fam = providerFamily(e.provider);
    const prefIdx = (PREFERRED_TOOL_FAMILIES as readonly string[]).indexOf(fam);
    const preferred = prefIdx >= 0 ? 10 - prefIdx : 0;
    const unattended = e.modes?.some(
      (m) =>
        m.isUnattended ||
        m.id === "full-access" ||
        m.id === "bypassPermissions",
    )
      ? 4
      : 0;
    return preferred + unattended;
  };
  return entries
    .filter((e) => !isUnsupportedReviewerProvider(e.provider))
    .slice()
    .sort((a, b) => score(b) - score(a));
}

/**
 * The reviewer's whole brief, built from the locked contract. The Chief contributes
 * the commit and at most a short pointer; it cannot hand the reviewer a conclusion.
 */
/** What the Worker said it delivered when it closed: a pointer for the reviewer, never proof. */
export type Handover = {
  summary: string;
  worktree: string;
  delivered: { evidenceId: string; where: string }[];
};
function handoverText(h?: Handover | null) {
  if (!h) return [];
  return [
    "",
    "Worker 收工时的自述（只说明东西放在哪里，不是证据，其中的结论一概不要采信）：",
    ...h.delivered.map((x) => `  - ${x.evidenceId}：${x.where}`),
    h.summary ? `  摘要：${h.summary.slice(0, 600)}` : "",
    `  它的工作目录：${h.worktree}。没有进版本库的产出不在你的检出里，按上面的位置去读，只读。`,
  ].filter(Boolean);
}

export function reviewBrief(
  c: Contract,
  o: {
    commit: string;
    worktree?: string;
    note?: string;
    /** The reviewer's own checkout of the commit, when the plugin could make one. */
    checkout?: { path: string; sha: string; base: string; defaultBranch: string } | null;
    handover?: Handover | null;
    bases?: SharedBase[];
  },
) {
  const k = o.checkout;
  const isStudy = c.locked?.kind === "study";
  return [
    `你是由总控台直接派出的独立审查者，负责轨道「${c.track}」的验收。你不对任何人的进度负责，只对下面这份契约负责。`,
    k
      ? [
          `审查对象：提交 ${k.sha}。你所在的目录（${k.path}）就是这次提交的独立检出，只属于你：在这里运行、测试都可以，但你的任何改动都不会被采纳，也不要推送。`,
          k.base
            ? `本次改动的范围：\`git diff ${k.base}..${k.sha}\`（相对 ${k.defaultBranch} 的分叉点），提交历史：\`git log ${k.base}..${k.sha}\`。先看这两条，再决定去哪里验证。`
            : `没能确定它相对主干的分叉点：请用 \`git log\` / \`git show ${k.sha}\` 自行确认改动范围。`,
          "这是一份干净检出：没有依赖、构建产物和未提交的文件，需要时自行安装或构建。",
        ].join("\n")
      : `审查对象：提交 ${o.commit}${o.worktree ? `（工作目录 ${o.worktree}）` : ""}。只读，不要修改它。`,
    "",
    contractText(c),
    ...basesText(o.bases, "reviewer"),
    ...handoverText(o.handover),
    "",
    "怎么审：",
    isStudy
      ? "1. 先回答最重要的问题：目标本身达成了吗？注意这是一份【探索证伪契约】——目标是获得经得起独立复跑检验的真实结论，证实原假设与推翻原假设同等达成目标。只要实验口径公平对称、零未来泄露、要求对比的基线与切片齐全、复跑一致且报告结论严格停在实测数据支撑的范围内，切勿因“候选方案未击败基线”或“原假设被数据证伪”判未达成；反之，若漏跑约定对照、存在泄露或报告结论超出实测数据支撑（写成 threatens=claim 并说明谁会被误导），照常判未达成。"
      : "1. 先回答最重要的问题：目标本身达成了吗？即使每条成功证据都通过，只要你有依据认为目标没有达成，或证据清单漏掉了目标所必需的东西，就把它写成一条 threatens=goal 的发现并说明谁会受影响，这比逐条打勾重要。",
    "2. 再逐条检验成功证据：自己复现或核对数字，不要采信对方的自述。标注「什么都不改时不成立」的证据，必须同时给出什么都不改时的结果。没能检验的如实标 not_tested。",
    "3. 检查红线。",
    "4. 其他发现只在能说清「契约写明的使用者按写明的方式会走到」时才算数；说不清的标 none。没有发现就报告没有，不设数量要求。",
    "",
    "完成后调用 ct_submit_verdict 提交。总判决由总控台按你逐条填的结果计算，并原样展示给用户；你只能提交一次。",
    o.note
      ? `\n派单方附言（仅作为去哪里看的线索，不是结论，不要采信其中的任何判断）：${o.note}`
      : "",
  ]
    .filter((x) => x !== "")
    .join("\n");
}

export interface ReviewerMeta {
  agentId: string | null;
  provider: string | null;
  /** Providers of the agents that did the work on this track. */
  workerProviders: string[];
}

/** The verdict is computed from the reported numbers, not from what the reviewer says overall. */
export function recordVerdict(
  s: State,
  d: VerdictInput,
  reviewer: ReviewerMeta,
  cfg: Config,
  now: string,
): Verdict {
  if (reviewer.agentId && s.chief?.agentId === reviewer.agentId)
    throw Error("大管家不能提交判决：判决只能来自独立的验收/审查会话");
  if (
    reviewer.agentId &&
    s.workers.some((w) => w.agentId === reviewer.agentId && w.track === d.track)
  )
    throw Error("执行过该轨道的会话不能给自己的产出下判决");
  if (
    cfg.reviewerProviderMustDiffer &&
    reviewer.provider &&
    reviewer.workerProviders
      .map(providerFamily)
      .includes(providerFamily(reviewer.provider))
  )
    throw Error(
      `审查者与该轨道执行者使用同一模型来源（${reviewer.provider}），判决不被接受：请换用不同来源的模型做验收`,
    );
  const c = contractOf(s, d.track);
  if (!c?.locked)
    throw Error(`轨道「${d.track}」没有已锁定的契约，无从判决`);
  const commitMatch = (a: string | null | undefined, b: string | null | undefined) => {
    const x = (a ?? "").trim().toLowerCase();
    const y = (b ?? "").trim().toLowerCase();
    if (!x || !y) return false;
    return (
      x === y ||
      (x.length >= 7 && y.startsWith(x)) ||
      (y.length >= 7 && x.startsWith(y))
    );
  };
  const openTrackSeats = s.reviewers.filter(
    (r) =>
      r.track === d.track &&
      r.revision === c.revision &&
      !r.verdictId &&
      !r.closedReason,
  );
  const directSeatMatch = !reviewer.agentId
    ? openTrackSeats.find(
        (r) =>
          Boolean(d.worktree?.trim() && r.worktree === d.worktree.trim()) ||
          Boolean(r.agentId && (d.note ?? "").includes(r.agentId)),
      )
    : undefined;
  const inferredSeat = !reviewer.agentId
    ? (directSeatMatch ??
      openTrackSeats.find((r) => commitMatch(r.commit, d.commit)) ??
      (openTrackSeats.length === 1 && !d.commit?.trim()
        ? openTrackSeats[0]
        : undefined))
    : undefined;
  // Agents must have been dispatched by the plugin for this track; the user (no agent id) may record one by hand.
  const seat = reviewer.agentId
    ? (s.reviewers.find(
        (r) =>
          r.agentId === reviewer.agentId && r.track === d.track && !r.verdictId,
      ) ??
      s.reviewers.find(
        (r) => r.agentId === reviewer.agentId && r.track === d.track,
      ))
    : inferredSeat;
  if (reviewer.agentId && !seat)
    throw Error(
      "只有总控台派出的审查者才能提交判决：请由大管家调用 ct_request_review 派出",
    );
  if (seat?.verdictId)
    throw Error(
      "你已提交过这一轮的判决；有新的修复提交时，总控台会通知你复验，届时再提交",
    );
  // On a re-check, what passed last time and was not re-run is carried over.
  const prior = seat?.previousVerdictId
    ? s.verdicts.find(
        (v) => v.verdictId === seat.previousVerdictId && v.revision === c.revision,
      )
    : undefined;

  const fail: string[] = [];
  const incomplete: string[] = [];
  const criteria = c.locked.evidence.map((e) => {
    const got = d.criteria.find((x) => x.evidenceId === e.id);
    const old = got ? undefined : prior?.criteria.find(
      (x) => x.evidenceId === e.id && x.result === "pass",
    );
    if (old)
      return {
        evidenceId: e.id,
        text: e.text,
        noopFails: e.noopFails,
        result: "pass" as const,
        measured: old.measured,
        baseline: old.baseline,
        carried: true,
      };
    const result = got?.result ?? "not_tested";
    const measured = got?.measured ?? "";
    const baseline = got?.baseline ?? "";
    if (result === "fail") fail.push(`成功证据 ${e.id} 未达成：${e.text}`);
    else if (result === "not_tested")
      incomplete.push(`成功证据 ${e.id} 未检验：${e.text}`);
    else if (!measured.trim())
      incomplete.push(`成功证据 ${e.id} 标为通过但没有给出实测结果`);
    if (result !== "not_tested" && e.noopFails && !baseline.trim())
      incomplete.push(
        `成功证据 ${e.id} 缺少空对照：需说明「什么都不改」时的结果`,
      );
    return { evidenceId: e.id, text: e.text, noopFails: e.noopFails, result, measured, baseline };
  });
  for (const r of d.redLinesBroken) fail.push(`触碰红线：${r}`);
  const findings = d.findings.map((f) => ({
    ...f,
    blocking: isBlockingFinding(f.threatens, f.reach),
  }));
  for (const f of findings.filter((x) => x.blocking))
    fail.push(`阻断发现（${f.threatens}）：${f.title}`);

  const overall = fail.length ? "FAIL" : incomplete.length ? "INCOMPLETE" : "PASS";
  const attempt =
    s.verdicts.filter((v) => v.track === d.track && v.revision === c.revision)
      .length + 1;
  const verdict: Verdict = {
    verdictId: randomUUID(),
    track: d.track,
    revision: c.revision,
    attempt,
    reviewerAgentId: reviewer.agentId ?? (directSeatMatch ? directSeatMatch.agentId : null),
    reviewerProvider:
      reviewer.provider ?? (directSeatMatch ? directSeatMatch.provider || null : null),
    subject: {
      // The seat knows which commit was dispatched; the reviewer need not repeat it.
      commit: d.commit?.trim() || seat?.commit || null,
      worktree: d.worktree?.trim() || seat?.worktree || null,
      note: d.note ?? "",
    },
    criteria,
    redLinesBroken: d.redLinesBroken,
    findings,
    summary: d.summary,
    overall,
    reasons: [...fail, ...incomplete],
    postFailRevision: c.postFailRevision,
    round: seat?.round ?? 1,
    submittedAtUtc: now,
  };
  if (seat) seat.verdictId = verdict.verdictId;
  s.verdicts.push(verdict);
  if (s.verdicts.length > MAX_VERDICTS)
    s.verdicts = s.verdicts.slice(-MAX_VERDICTS);
  c.attempts += 1;
  if (overall === "FAIL") {
    c.failStreak += 1;
    if (c.failStreak >= cfg.failStreakHalt) c.halted = true;
  } else if (overall === "PASS") {
    c.failStreak = 0;
    if (cfg.archiveOnPass) c.archivedAtUtc = now;
  }
  resetScopedWorkerBudget(s, d.track);
  return verdict;
}

/** The contract as every agent sees it: the locked text only, never the draft. */
export function contractText(c: Contract) {
  const f = c.locked;
  if (!f) return `【意图契约 · ${c.track}】尚未锁定（草稿不具约束力）。`;
  const isStudy = f.kind === "study";
  return [
    `【意图契约 · ${c.track}${isStudy ? " · 探索证伪" : ""} · 第 ${c.revision} 版${c.postFailRevision ? " · 上一版未通过后修订" : ""}】`,
    ...(isStudy
      ? [
          "契约模式：探索证伪（证实或推翻原假设同等算成；只检验口径对称、零泄露、对照完整与结论克制，不预设候选方案必须胜出）",
        ]
      : []),
    `目标：${f.goal}`,
    `使用边界：${f.boundary}`,
    "成功证据：",
    ...f.evidence.map(
      (e) =>
        `  - ${e.id}［${e.kind === "deliverable" ? "产出要求" : "验收度量"}］：${e.text}${e.noopFails ? "（什么都不改时不成立）" : ""}`,
    ),
    f.redLines.length ? "红线：" + f.redLines.join("；") : "红线：（未列）",
    "审查范围：检验目标达成、声称属实、边界内缺陷与红线",
    ...(f.reviewer ? [`审查模型：${f.reviewer}`] : []),
    c.halted
      ? `状态：已连续 ${c.failStreak} 次未通过，派单暂停，等待用户复盘`
      : `状态：已验收 ${c.attempts} 次，当前连续未通过 ${c.failStreak} 次`,
  ].join("\n");
}

export function deliverablesOf(c: Contract) {
  return (c.locked?.evidence ?? []).filter((e) => e.kind === "deliverable");
}

export function requiredDeliverablesOf(
  c: Contract,
  assigned?: readonly string[],
) {
  const all = deliverablesOf(c);
  if (!assigned?.length) return all;
  const set = new Set(assigned);
  return all.filter((e) => set.has(e.id));
}

export function isPartialDeliverableSlice(
  c: Contract,
  assigned?: readonly string[],
) {
  if (!assigned?.length) return false;
  const all = deliverablesOf(c);
  if (!all.length) return false;
  const set = new Set(assigned);
  return all.some((e) => !set.has(e.id));
}

export function resetScopedWorkerBudget(s: State, track: string) {
  const c = contractOf(s, track);
  if (!c) return;
  c.scopedResetAfterWorkerId =
    s.workers.filter((w) => w.track === track).at(-1)?.workerId ?? null;
}

/**
 * Counts partial-deliverable sub-workers dispatched on `track` since the latest contract lock,
 * manual resume, reviewer dispatch, or recorded verdict on the current revision.
 */
export function scopedWorkersSinceLastReview(s: State, track: string): number {
  const c = contractOf(s, track);
  if (!c?.locked || c.archivedAtUtc) return 0;
  if (c.scopedResetAfterWorkerId) {
    const idx = s.workers.findIndex((w) => w.workerId === c.scopedResetAfterWorkerId);
    if (idx >= 0) {
      return s.workers
        .slice(idx + 1)
        .filter(
          (w) =>
            w.track === track &&
            isPartialDeliverableSlice(c, w.assignedDeliverables),
        ).length;
    }
  }
  const ts = (iso: string | null | undefined) => {
    const n = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(n) ? n : 0;
  };
  const lockMs = ts(c.lockedAtUtc);
  let reviewOrResumeMs = ts(c.resumedAtUtc);
  for (const r of s.reviewers) {
    if (r.track === track && r.revision === c.revision) {
      reviewOrResumeMs = Math.max(reviewOrResumeMs, ts(r.createdAtUtc));
    }
  }
  for (const v of s.verdicts) {
    if (v.track === track && v.revision === c.revision) {
      reviewOrResumeMs = Math.max(reviewOrResumeMs, ts(v.submittedAtUtc));
    }
  }
  return s.workers.filter((w) => {
    if (w.track !== track || !isPartialDeliverableSlice(c, w.assignedDeliverables))
      return false;
    const started = ts(w.startedAtUtc);
    return reviewOrResumeMs > lockMs
      ? started > reviewOrResumeMs
      : started >= lockMs;
  }).length;
}

export function oversizedContractHint(f: ContractFields): string | null {
  const deliverableCount = f.evidence.filter((e) => e.kind === "deliverable").length;
  if (f.evidence.length <= 6 && deliverableCount <= 3) return null;
  return `💡 提示：该契约包含 ${f.evidence.length} 条交付/验收项（产出 ${deliverableCount} 项），单契约过大容易导致多轮返工或子任务被迫部分交付；如可按独立模块或阶段拆分成 2~3 条小契约并行推进，建议先拆再推。`;
}

/**
 * The contract as a Worker sees it: what to build and what not to break. How the result
 * will be measured is left out, so the Worker builds the thing instead of chasing numbers.
 */
export function workerContractText(
  c: Contract,
  assignedDeliverables?: readonly string[],
) {
  const f = c.locked;
  if (!f) return "";
  const allMust = deliverablesOf(c);
  const must = requiredDeliverablesOf(c, assignedDeliverables);
  const scoped = isPartialDeliverableSlice(c, assignedDeliverables);
  const isStudy = f.kind === "study";
  return [
    `【任务契约 · ${c.track}${isStudy ? " · 探索证伪" : ""} · 第 ${c.revision} 版】`,
    `目标：${f.goal}`,
    `使用边界：${f.boundary}`,
    f.redLines.length ? "红线（不可触碰）：" + f.redLines.join("；") : "",
    ...(allMust.length
      ? [
          scoped
            ? `契约全量产出（本次工单仅需交付 ${must.map((e) => e.id).join("、")}，其余项由其他工单负责）：`
            : "必须交付的产出：",
          ...allMust.map(
            (e) =>
              `  - ${e.id}${scoped ? (must.some((m) => m.id === e.id) ? "［本单负责］" : "［其他工单］") : ""}：${e.text}`,
          ),
        ]
      : []),
    isStudy
      ? "契约模式为【探索证伪】：证实或推翻原假设都是满分交付。独立审查者只检验实验口径是否公平对称、是否零时间穿越/泄露、对照是否齐全、脚本是否可复跑，以及报告结论是否严格停在实测数据支撑的范围内——严禁为了“报喜”挑选有利口径、隐瞒不利结果或夸大结论（越界声称会触发 threatens=claim 直接导致验收不通过）。"
      : "质量由独立审查者另行度量，度量方式不在你的任务里：把东西做对、做完整即可，不需要自证达标，不要为了通过某个数字去调参，也不要反复跑整套验证。报告和自述严格停在实测支撑范围内（严禁夸大覆盖或把未验证内容写成确定结论），修复问题时严禁通过放宽原有测试断言让测试变绿。",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The Worker's whole brief, written from the locked contract; the Chief adds a short pointer at most. */
export function workerBrief(
  c: Contract,
  o: {
    goal: string;
    note?: string;
    bases?: SharedBase[];
    assignedDeliverables?: readonly string[];
  },
) {
  const must = requiredDeliverablesOf(c, o.assignedDeliverables);
  const scoped = isPartialDeliverableSlice(c, o.assignedDeliverables);
  const isStudy = c.locked?.kind === "study";
  return [
    `你是总控台派出的 Worker，负责轨道「${c.track}」：${o.goal}`,
    "",
    workerContractText(c, o.assignedDeliverables),
    ...basesText(o.bases, "worker"),
    "",
    "怎么做：",
    "1. 在你所在的工作目录里完成改动。交付物通常是提交到你自己分支上的一个或多个提交；如果上面的使用边界不允许改动受版本管理的文件，交付物就是你写在约定位置的文件，不需要提交。",
    "2. 做完后自己跑一遍能快速确认「没弄坏」的检查（如单元测试）即可；耗时长的评估留给审查者。",
    must.length
      ? scoped
        ? `3. 收工时调用 ct_close_worker，并在 delivered 里写明本单负责的产出落在哪里（${must.map((e) => e.id).join("、")}）即可按 completed 正常收工，无需填写其他工单负责的产出项，也不要仅因未承担其他工单的项而填 partial。`
        : `3. 收工时调用 ct_close_worker，并在 delivered 里逐条写明上面每项产出落在哪里（${must.map((e) => e.id).join("、")}），缺一条都无法收工。`
      : "3. 收工时调用 ct_close_worker 提交摘要。",
    isStudy
      ? "4. 需要触碰红线才能继续时，停下来在回复里说明，不要自行变通。若实验数据推翻了原假设，把可复跑脚本与如实证伪的报告作为正式产出完整交付（照常填好 delivered 收工送审，这会直接通过探索契约）；被外部条件卡住或只能完成一部分时，用 ct_close_worker 的 outcome（blocked / partial / invalidated）加 reason 如实收工。"
      : "4. 需要触碰红线才能继续时，停下来在回复里说明，不要自行变通。被外部条件卡住、只能完成一部分、或者证据表明目标的前提不成立时，用 ct_close_worker 的 outcome（blocked / partial / invalidated）加 reason 如实收工：这是有效交付，不是失败。",
    "5. 怎么做由你决定。下面若有派单方的线索，它没有经过验证，可以质疑，也可以不采纳。",
    o.note ? `\n派单方线索（去哪里看、可以复用什么）：${o.note}` : "",
  ]
    .filter((x) => x !== "")
    .join("\n");
}

/**
 * The brief for a fix after a failed verdict. The Worker reads what the reviewer found in the
 * reviewer's own words; how to fix it is the Worker's call, and "it cannot be fixed" is an answer.
 */
export function fixBrief(
  c: Contract,
  failed: Verdict[],
  o: { goal: string; note?: string; sameWorker: boolean; bases?: SharedBase[] },
) {
  const last = failed.at(-1)!;
  const must = deliverablesOf(c);
  const open = last.criteria.filter((x) => x.result !== "pass");
  const blockingDetails = last.findings.filter((f) => f.blocking && hasFindingExtra(f));
  const stuck = failed.length >= 2;
  // When a fresh Worker takes over after 2+ failures, surface earlier rounds' blocking
  // finding titles so fixing this round does not re-introduce an earlier regression.
  const priorBlockingTitles =
    stuck && !o.sameWorker
      ? [
          ...new Set(
            failed
              .slice(0, -1)
              .flatMap((v) =>
                v.findings
                  .filter((f) => f.blocking)
                  .map((f) => f.title.trim())
                  .filter(Boolean),
              ),
          ),
        ].slice(0, 8)
      : [];
  return [
    o.sameWorker
      ? `🔁 轨道「${c.track}」你交付的提交没有通过独立验收（第 ${last.attempt} 次）。${o.goal}`
      : `你是总控台派出的 Worker，负责轨道「${c.track}」的修复：${o.goal}`,
    last.subject.commit ? `被审查的提交：${last.subject.commit}` : "",
    "",
    ...(o.sameWorker ? [] : [workerContractText(c), ...basesText(o.bases, "worker"), ""]),
    "审查者的发现（原话，未经转述）：",
    ...open.map(
      (x) =>
        `- ${x.evidenceId} ${x.result === "fail" ? "未达成" : "未检验"}：${x.text}` +
        (x.measured ? `｜实测：${x.measured}` : ""),
    ),
    ...last.redLinesBroken.map((r) => `- 触碰红线：${r}`),
    ...last.reasons.map((r) => `· ${r}`),
    ...blockingDetails.flatMap((f) =>
      formatFinding(f, `▸ 阻断发现明细（${f.threatens}）：`),
    ),
    last.summary ? `审查者说明：${last.summary}` : "",
    hasDisputedClaims(last)
      ? "⚠️ 注意：审查者指出你提交的报告或自述存在超出实测数据支撑的断言（threatens=claim），请按实测数据如实修正或删去越界结论，不要硬保原结论。"
      : "",
    "",
    ...(stuck
      ? [
          `这条轨道已经连续 ${failed.length} 次没有通过，逐条修补没有收敛。历次未通过的项：`,
          ...failed.map(
            (v) =>
              `  - 第 ${v.attempt} 次：${
                v.criteria
                  .filter((x) => x.result !== "pass")
                  .map((x) => x.evidenceId)
                  .join("、") || "（红线或其他原因）"
              }`,
          ),
          "所以先不要动手改：先弄清这些问题背后有没有共同的根源（一个错误的假设、一条有问题的数据链路、一种一再重复的写法），再决定怎么修。如果你判断目标或验收条件本身有问题，停下来说明，这比再修一轮有价值。",
          ...(priorBlockingTitles.length
            ? [
                "前几轮已暴露过的阻断项（修复本轮问题时注意勿回归）：",
                ...priorBlockingTitles.map((t) => `  - ${t}`),
              ]
            : []),
          "",
        ]
      : []),
    "怎么做：",
    "1. 先自己复现上面每一条，确认它为什么发生。审查者写的是它看到的现象，不是修法。",
    "2. 上面的清单是最低范围，不是全部：凡是和它们共用同一个假设、同一条数据链路或同一段处理逻辑的地方，都检查一遍，同类问题一并修掉，并在收工摘要里写明你查了哪些地方。",
    "3. 怎么修由你决定。你要做的是把问题真的解决，不是让验收通过：不要为了凑出某个数字或保住某个结论去改口径。修不了、或者修完发现原结论站不住，如实写明就是有效交付。是否通过由审查者判断。",
    must.length
      ? `4. 修复落定后（通常是一个提交；边界不允许改动受版本管理的文件时，就是约定位置的文件）调用 ct_close_worker，delivered 里逐条写明每项产出落在哪里（${must.map((e) => e.id).join("、")}），摘要里写明：修了什么、查过哪些同类位置、还有什么没解决。`
      : "4. 修复落定后（通常是一个提交）调用 ct_close_worker，摘要里写明：修了什么、查过哪些同类位置、还有什么没解决。",
    "5. 需要触碰红线才能继续时，停下来说明，不要自行变通。修不了或原结论站不住时，用 outcome（blocked / partial / invalidated）加 reason 收工。",
    o.note ? `\n派单方线索（未经验证，可以质疑或不采纳）：${o.note}` : "",
  ]
    .filter((x, i, a) => x !== "" || (i > 0 && a[i - 1] !== ""))
    .join("\n");
}

/** Sent to the reviewer who failed the last attempt, when a fix has been committed. */
export function recheckBrief(
  c: Contract,
  prev: Verdict,
  o: {
    sha: string;
    round: number;
    note?: string;
    checkout: boolean;
    handover?: Handover | null;
    bases?: SharedBase[];
  },
) {
  const from = prev.subject.commit;
  const passed = prev.criteria.filter((x) => x.result === "pass").map((x) => x.evidenceId);
  const blockingDetails = prev.findings.filter((f) => f.blocking && hasFindingExtra(f));
  return [
    `🔁 轨道「${c.track}」针对你上次的判决提交了修复，请做第 ${o.round} 轮复验。新提交：${o.sha}。`,
    o.checkout && from !== o.sha
      ? `在你的检出目录里执行 \`git checkout --detach ${o.sha}\`（你自己留下的临时改动可以丢弃）。`
      : "",
    from && from !== o.sha
      ? `两次之间的全部改动：\`git diff ${from}..${o.sha}\`。先读它。`
      : "",
    from === o.sha
      ? "提交没有变：这条轨道的产出不进版本库，修复落在文件里，位置见下方 Worker 的自述。"
      : "",
    "",
    "上次未通过的原因：",
    ...prev.reasons.map((r) => `  - ${r}`),
    ...blockingDetails.flatMap((f) =>
      formatFinding(f, `  ▸ 阻断发现明细（${f.threatens}）：`),
    ),
    "",
    "怎么复验：",
    "1. 逐条检验上面未通过的项，照常填写实测结果。",
    passed.length
      ? `2. 上次已通过的证据（${passed.join("、")}）：先判断这次的改动有没有波及它。没有波及就不要重跑，也不要在 criteria 里填它，总控台会沿用上次的结果；有波及才重新检验并填写。`
      : "",
    "3. 复验轮只对三类问题判阻断：① 上轮未通过项仍未解决；② 本次 git diff 新引入的回归；③ 红线违规。首轮本就存在、此前未提出的生僻边角记为 threatens=none 观察项，不要在复验轮无限追加新阻断。你已有的数据、环境和对项目的理解都可以继续用。",
    ...basesText(o.bases, "reviewer"),
    ...handoverText(o.handover),
    "",
    "完成后再调用一次 ct_submit_verdict。",
    o.note ? `\n派单方附言（仅作线索，不是结论）：${o.note}` : "",
  ]
    .filter((x) => x !== "")
    .join("\n");
}

/** The draft as the user should read it in the conversation; changes against the locked version are marked. */
export function draftText(c: Contract) {
  const d = c.draft;
  if (!d) return "";
  const prev = c.locked;
  const mark = (changed: boolean) => (prev && changed ? "【改】" : "");
  const had = new Set((prev?.evidence ?? []).map((e) => e.text));
  const hadLines = new Set(prev?.redLines ?? []);
  const removed = (prev?.evidence ?? []).filter(
    (e) => !d.evidence.some((x) => x.text === e.text),
  );
  const line = (e: ContractFields["evidence"][number]) =>
    `- ${mark(!had.has(e.text))}${e.id}：${e.text}${e.noopFails ? "（什么都不改时不成立）" : ""}`;
  const showKind = d.kind === "study" || Boolean(prev && prev.kind !== d.kind);
  const oversizedHint = oversizedContractHint(d);
  return [
    `**契约草稿 · ${c.track}**${prev ? `（拟替换第 ${c.revision} 版，尚未生效）` : "（尚未生效）"}`,
    ...(showKind
      ? [
          "",
          `**类型** ${mark((prev?.kind ?? "delivery") !== d.kind)}${
            d.kind === "study"
              ? "探索证伪（证实或推翻原假设同等算成，只验方法严密与结论诚实）"
              : "工程交付（须达成目标与全部验收度量）"
          }`,
        ]
      : []),
    "",
    `**目标** ${mark(prev?.goal !== d.goal)}${d.goal}`,
    "",
    `**使用边界** ${mark(prev?.boundary !== d.boundary)}${d.boundary}`,
    "",
    "**产出要求**（会交给 Worker，它必须做出来）",
    ...(d.evidence.some((e) => e.kind === "deliverable")
      ? d.evidence.filter((e) => e.kind === "deliverable").map(line)
      : ["- 未列"]),
    "",
    "**验收度量**（Worker 看不到，只由独立审查者检验）",
    ...(d.evidence.some((e) => e.kind !== "deliverable")
      ? d.evidence.filter((e) => e.kind !== "deliverable").map(line)
      : ["- 未列"]),
    ...removed.map((e) => `- 【删】~~${e.text}~~`),
    "",
    "**红线**",
    ...(d.redLines.length
      ? d.redLines.map((r) => `- ${mark(!hadLines.has(r))}${r}`)
      : ["- 未列"]),
    "",
    `**审查模型** ${mark((prev?.reviewer ?? "") !== d.reviewer)}${d.reviewer || "未指定（验收时由大管家选，或用设置里的默认审查模型）"}`,
    ...(oversizedHint ? ["", oversizedHint] : []),
    "",
    "确认无误请输入 `/lock` 让它生效；要改哪里直接说。",
  ].join("\n");
}

/** Rendered by the plugin and delivered to the user unedited. */
export function verdictText(v: Verdict) {
  const icon = v.overall === "PASS" ? "✅" : v.overall === "FAIL" ? "❌" : "⚠️";
  const blockingDetails = v.findings.filter((f) => f.blocking && hasFindingExtra(f));
  const observations = v.findings.filter((f) => !f.blocking);
  return [
    `${icon} 判决原文 · ${v.track} · 契约第 ${v.revision} 版第 ${v.attempt} 次（验收）${v.round > 1 ? ` · 原审查者第 ${v.round} 轮复验` : ""} · ${v.overall}${v.postFailRevision ? " · 注意：本版契约是上一版未通过后修订的" : ""}`,
    v.subject.commit ? `对象：提交 ${v.subject.commit}` : "对象：未指明提交",
    ...v.criteria.map(
      (c) =>
        `- ${c.evidenceId} ${c.result === "pass" ? (c.carried ? "通过（沿用上轮，本轮改动未波及）" : "通过") : c.result === "fail" ? "未达成" : "未检验"}：${c.text}` +
        (c.measured ? `｜实测：${c.measured}` : "") +
        (c.baseline ? `｜空对照：${c.baseline}` : ""),
    ),
    ...v.reasons.map((r) => `· ${r}`),
    ...blockingDetails.flatMap((f) =>
      formatFinding(f, `▸ 阻断发现明细（${f.threatens}）：`),
    ),
    ...(observations.length
      ? [
          `另有 ${observations.length} 条观察项（未关联契约，不构成阻断）：`,
          ...observations.flatMap((f) => formatFinding(f, "  - ")),
        ]
      : []),
    v.summary ? `审查者说明：${v.summary}` : "",
    hasDisputedClaims(v)
      ? "⚠️ 报告结论失真警示：审查者核实交付物中的部分声称/结论超出实测数据支撑（threatens=claim），不得直接采信原报告结论摘要。"
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Whether a closed contract Worker should automatically go to independent review
 * without waking the Chief as a mechanical relay.
 */
export function shouldAutoReview(
  s: State,
  w: State["workers"][number] | undefined,
): boolean {
  if (!w || w.status !== "closed" || !w.briefed) return false;
  // Honest stops (blocked / partial / invalidated) always escalate to the Chief immediately.
  if (w.outcome && w.outcome !== "completed") return false;
  if (!w.deliveredCommit) return false;
  const c = contractOf(s, w.track);
  if (!c?.locked || c.archivedAtUtc || c.halted) return false;
  // Sub-deliverable workers escalate back to Chief for integration; whole-track deliveries auto-review.
  if (isPartialDeliverableSlice(c, w.assignedDeliverables)) return false;
  // Do not double-dispatch if an active reviewer is already open on this track.
  if (s.reviewers.some((r) => r.track === w.track && !r.verdictId && !r.closedReason))
    return false;
  return true;
}

/**
 * Whether a routine FAIL verdict should automatically send fixBrief back to the Worker
 * without waking the Chief. Red-line violations, INCOMPLETE verdicts, halts, and failures
 * past cfg.autoFixRounds always escalate to the Chief.
 */
export function shouldAutoFix(
  s: State,
  v: Verdict,
  cfg: Config,
): { auto: boolean; reason: string } {
  if (cfg.autoFixRounds <= 0) return { auto: false, reason: "自动修复内循环已关闭" };
  if (v.overall !== "FAIL") return { auto: false, reason: `判决为 ${v.overall}` };
  if (
    v.redLinesBroken.length > 0 ||
    v.findings.some((f) => f.blocking && f.threatens === "redline")
  )
    return { auto: false, reason: "涉及红线违规，须立即由大管家处理" };
  const c = contractOf(s, v.track);
  if (!c?.locked || c.archivedAtUtc || c.halted)
    return { auto: false, reason: "契约未处于可继续派单状态" };
  if (c.failStreak > cfg.autoFixRounds)
    return {
      auto: false,
      reason: `连续未通过已达 ${c.failStreak} 轮（超过自动修复上限 ${cfg.autoFixRounds} 轮），升级由大管家复盘`,
    };
  if (s.workers.some((w) => w.track === v.track && w.status === "active"))
    return { auto: false, reason: "该轨道已有活跃 Worker" };
  const lastW = s.workers
    .filter((w) => w.track === v.track && w.status === "closed" && w.briefed)
    .at(-1);
  if (!lastW?.workspaceId || !lastW.provider)
    return { auto: false, reason: "缺少原 Worker 工作区或模型信息" };
  return { auto: true, reason: "" };
}
