import { randomUUID } from "node:crypto";
import type {
  Config,
  Contract,
  ContractFields,
  ScheduleFinding,
  ScheduleVerdict,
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

export type Seen = Record<
  string,
  { firstSeenUtc: string; lastRunId: string | null; runs: number }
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
): { findings: (T & { repeat: number })[]; seen: Seen } {
  const next: Seen = { ...(seen ?? {}) };
  const out = findings.map((f) => {
    const key = fingerprint(f);
    const prev = next[key];
    if (!prev) {
      next[key] = { firstSeenUtc: now, lastRunId: runId, runs: 1 };
      return { ...f, repeat: 0 };
    }
    // The same run reported twice (tool + parsed output) is not a repeat.
    if (runId && prev.lastRunId === runId) return { ...f, repeat: prev.runs - 1 };
    next[key] = { ...prev, lastRunId: runId, runs: prev.runs + 1 };
    return { ...f, repeat: prev.runs };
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
export function worthWaking(findings: { repeat?: number }[]) {
  return findings.some(
    (f) => !f.repeat || REPEAT_ESCALATIONS.includes(f.repeat),
  );
}

/** Tools a Chief past the hard handoff limit may still use: wind down, nothing new. */
export const HANDOFF_ONLY_OPS = ["get_status", "prepare_handoff", "close_worker"];

type FieldsInput = {
  goal: string;
  boundary: string;
  evidence: { id?: string; text: string; noopFails?: boolean }[];
  redLines: string[];
  tier: ContractFields["tier"];
};

export function normalizeFields(input: FieldsInput): ContractFields {
  const used = new Set<string>();
  const evidence = input.evidence.map((e, idx) => {
    let id = (e.id ?? "").trim() || `E${idx + 1}`;
    while (used.has(id)) id = `${id}-${idx + 1}`;
    used.add(id);
    return { id, text: e.text.trim(), noopFails: Boolean(e.noopFails) };
  });
  return {
    goal: input.goal.trim(),
    boundary: input.boundary.trim(),
    evidence,
    redLines: input.redLines.map((r) => r.trim()).filter(Boolean),
    tier: input.tier,
  };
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
      attempts: 0,
      failStreak: 0,
      halted: false,
      history: [],
    };
    s.contracts.push(c);
  }
  return c;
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
  c.draft = normalizeFields(fields);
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
  // Re-locking is the user's review of a failing streak, so dispatch may resume.
  c.failStreak = 0;
  c.halted = false;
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
  kind: "acceptance" | "challenge";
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
export function unattendedMode(provider: string) {
  return provider.split("/")[0].trim().toLowerCase() === "claude"
    ? "bypassPermissions"
    : "full-access";
}

export function providerFamily(p: string | null | undefined) {
  return (p ?? "").split("/")[0].trim().toLowerCase();
}

/**
 * The reviewer's whole brief, built from the locked contract. The Chief contributes
 * the commit and at most a short pointer; it cannot hand the reviewer a conclusion.
 */
export function reviewBrief(
  c: Contract,
  o: { kind: "acceptance" | "challenge"; commit: string; worktree?: string; note?: string },
) {
  return [
    `你是由总控台直接派出的独立审查者，负责轨道「${c.track}」的${o.kind === "challenge" ? "挑战审查" : "验收"}。你不对任何人的进度负责，只对下面这份契约负责。`,
    `审查对象：提交 ${o.commit}${o.worktree ? `（工作目录 ${o.worktree}）` : ""}。只读，不要修改它。`,
    "",
    contractText(c),
    "",
    "怎么审：",
    "1. 先回答最重要的问题：目标本身达成了吗？即使每条成功证据都通过，只要你有依据认为目标没有达成，或证据清单漏掉了目标所必需的东西，就把它写成一条 threatens=goal 的发现并说明谁会受影响，这比逐条打勾重要。",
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
  // Agents must have been dispatched by the plugin for this track; the user (no agent id) may record one by hand.
  const seat = reviewer.agentId
    ? (s.reviewers.find(
        (r) =>
          r.agentId === reviewer.agentId && r.track === d.track && !r.verdictId,
      ) ??
      s.reviewers.find(
        (r) => r.agentId === reviewer.agentId && r.track === d.track,
      ))
    : undefined;
  if (reviewer.agentId && !seat)
    throw Error(
      "只有总控台派出的审查者才能提交判决：请由大管家调用 ct_request_review 派出",
    );
  if (seat?.verdictId) throw Error("你已提交过判决；如需复审请重新派出审查者");

  const fail: string[] = [];
  const incomplete: string[] = [];
  const criteria = c.locked.evidence.map((e) => {
    const got = d.criteria.find((x) => x.evidenceId === e.id);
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
    kind: d.kind,
    reviewerAgentId: reviewer.agentId,
    reviewerProvider: reviewer.provider,
    subject: {
      commit: d.commit?.trim() || null,
      worktree: d.worktree?.trim() || null,
      note: d.note ?? "",
    },
    criteria,
    redLinesBroken: d.redLinesBroken,
    findings,
    summary: d.summary,
    overall,
    reasons: [...fail, ...incomplete],
    postFailRevision: c.postFailRevision,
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
  }
  return verdict;
}

const TIER_LABEL = { low: "低", mid: "中", high: "高" } as const;

export function tierScope(tier: ContractFields["tier"]) {
  return tier === "low"
    ? "只检验「目标是否达成」与「红线」；其余一律记为观察项"
    : tier === "high"
      ? "检验目标达成、声称属实、边界内缺陷、红线，并允许对抗性挑战"
      : "检验目标达成、声称属实、边界内缺陷、红线";
}

/** The contract as every agent sees it: the locked text only, never the draft. */
export function contractText(c: Contract) {
  const f = c.locked;
  if (!f) return `【意图契约 · ${c.track}】尚未锁定（草稿不具约束力）。`;
  return [
    `【意图契约 · ${c.track} · 第 ${c.revision} 版${c.postFailRevision ? " · 上一版未通过后修订" : ""} · 档位${TIER_LABEL[f.tier]}】`,
    `目标：${f.goal}`,
    `使用边界：${f.boundary}`,
    "成功证据：",
    ...f.evidence.map(
      (e) => `  - ${e.id}：${e.text}${e.noopFails ? "（什么都不改时不成立）" : ""}`,
    ),
    f.redLines.length ? "红线：" + f.redLines.join("；") : "红线：（未列）",
    `审查范围：${tierScope(f.tier)}`,
    c.halted
      ? `状态：已连续 ${c.failStreak} 次未通过，派单暂停，等待用户复盘`
      : `状态：已验收 ${c.attempts} 次，当前连续未通过 ${c.failStreak} 次`,
  ].join("\n");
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
  return [
    `**契约草稿 · ${c.track}**${prev ? `（拟替换第 ${c.revision} 版，尚未生效）` : "（尚未生效）"}`,
    "",
    `**目标** ${mark(prev?.goal !== d.goal)}${d.goal}`,
    "",
    `**使用边界** ${mark(prev?.boundary !== d.boundary)}${d.boundary}`,
    "",
    "**成功证据**",
    ...d.evidence.map(
      (e) =>
        `- ${mark(!had.has(e.text))}${e.id}：${e.text}${e.noopFails ? "（什么都不改时不成立）" : ""}`,
    ),
    ...removed.map((e) => `- 【删】~~${e.text}~~`),
    "",
    "**红线**",
    ...(d.redLines.length
      ? d.redLines.map((r) => `- ${mark(!hadLines.has(r))}${r}`)
      : ["- 未列"]),
    "",
    `**档位** ${mark(prev?.tier !== d.tier)}${TIER_LABEL[d.tier]}`,
    "",
    "确认无误请输入 `/lock` 让它生效；要改哪里直接说。",
  ].join("\n");
}

/** Rendered by the plugin and delivered to the user unedited. */
export function verdictText(v: Verdict) {
  const icon = v.overall === "PASS" ? "✅" : v.overall === "FAIL" ? "❌" : "⚠️";
  return [
    `${icon} 判决原文 · ${v.track} · 契约第 ${v.revision} 版第 ${v.attempt} 次${v.kind === "challenge" ? "（挑战）" : "（验收）"} · ${v.overall}${v.postFailRevision ? " · 注意：本版契约是上一版未通过后修订的" : ""}`,
    v.subject.commit ? `对象：提交 ${v.subject.commit}` : "对象：未指明提交",
    ...v.criteria.map(
      (c) =>
        `- ${c.evidenceId} ${c.result === "pass" ? "通过" : c.result === "fail" ? "未达成" : "未检验"}：${c.text}` +
        (c.measured ? `｜实测：${c.measured}` : "") +
        (c.baseline ? `｜空对照：${c.baseline}` : ""),
    ),
    ...v.reasons.map((r) => `· ${r}`),
    v.findings.filter((f) => !f.blocking).length
      ? `另有 ${v.findings.filter((f) => !f.blocking).length} 条观察项（未关联契约，不构成阻断）`
      : "",
    v.summary ? `审查者说明：${v.summary}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
