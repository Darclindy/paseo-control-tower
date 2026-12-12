import type { State } from "./contracts";

// Health signals computed from facts the plugin itself recorded. Nothing here is
// reported by an agent, so none of it can drift with anyone's wording.

export type SignalLevel = "ok" | "warn" | "bad";
export interface Signal {
  key: string;
  label: string;
  value: string;
  level: SignalLevel;
  hint: string;
}

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

export function computeSignals(s: State, now = Date.now()): Signal[] {
  const out: Signal[] = [];
  const add = (
    key: string,
    label: string,
    value: string,
    level: SignalLevel,
    hint: string,
  ) => out.push({ key, label, value, level, hint });

  // 1. Is work happening under a contract at all?
  const recent = s.workers.slice(-20);
  const lockedTracks = new Set(
    s.contracts.filter((c) => c.locked).map((c) => c.track),
  );
  if (recent.length) {
    const uncovered = recent.filter((w) => !lockedTracks.has(w.track)).length;
    const share = pct(uncovered, recent.length);
    add(
      "uncontracted",
      "无契约派单",
      `${share}%（近 ${recent.length} 单中 ${uncovered} 单）`,
      share > 50 ? "bad" : share > 20 ? "warn" : "ok",
      "没有锁定契约的任务，成不成只能听大管家说。",
    );
  }

  // 2. Are the goalposts moving?
  const revisions = s.contracts.reduce((n, c) => n + c.history.length, 0);
  const afterFail =
    s.contracts.reduce(
      (n, c) => n + c.history.filter((h) => h.afterFail).length,
      0,
    );
  if (s.contracts.length)
    add(
      "revisions",
      "契约修订",
      `${revisions} 次，其中未通过后修订 ${afterFail} 次`,
      afterFail >= 2 ? "bad" : afterFail === 1 ? "warn" : "ok",
      "失败之后改标准，是目标被悄悄替换的最直接迹象。",
    );

  // 3. How do verdicts come out?
  const last = s.verdicts.slice(-10);
  if (last.length) {
    const fail = last.filter((v) => v.overall === "FAIL").length;
    const incomplete = last.filter((v) => v.overall === "INCOMPLETE").length;
    add(
      "verdicts",
      "近期判决",
      `通过 ${last.length - fail - incomplete} · 未通过 ${fail} · 不完整 ${incomplete}`,
      fail > last.length / 2 ? "bad" : fail || incomplete ? "warn" : "ok",
      "不完整多，说明审查没有真正检验；未通过多，说明在同一条路上反复撞墙。",
    );
    const allPass = last.length >= 5 && fail + incomplete === 0;
    if (allPass)
      add(
        "rubber-stamp",
        "审查是否流于形式",
        `最近 ${last.length} 次全部通过`,
        "warn",
        "一路全过未必是好事：请抽看一份判决的实测数字和空对照。",
      );
  }
  const halted = s.contracts.filter((c) => c.halted).length;
  if (halted)
    add(
      "halted",
      "已暂停的轨道",
      `${halted} 条`,
      "bad",
      "连续未通过，等你复盘后才能继续。",
    );

  // 4. How much effort goes into each acceptance?
  for (const c of s.contracts.filter((x) => x.locked)) {
    const workers = s.workers.filter((w) => w.track === c.track).length;
    const reviews = s.reviewers.filter((r) => r.track === c.track).length;
    if (workers + reviews < 4) continue;
    const share = pct(reviews, workers + reviews);
    add(
      "share:" + c.track,
      `精力占比 · ${c.track}`,
      `执行 ${workers} 单 · 审查 ${reviews} 单（审查占 ${share}%）`,
      share > 50 ? "warn" : workers >= 8 && reviews === 0 ? "warn" : "ok",
      "审查占比过高是本末倒置；干了很多却从不验收，是在回避判决。",
    );
  }

  // 4b. Delivered but never judged; reviews that never report back.
  for (const c of s.contracts.filter((x) => x.locked)) {
    const seats = s.reviewers.filter((r) => r.track === c.track);
    const lastReview = seats.map((r) => r.createdAtUtc).sort().at(-1) ?? "";
    const unjudged = s.workers.filter(
      (w) =>
        w.track === c.track &&
        w.status === "closed" &&
        (w.endedAtUtc ?? "") > lastReview,
    ).length;
    if (unjudged)
      add(
        "unjudged:" + c.track,
        `已交付未验收 · ${c.track}`,
        `${unjudged} 单完工后还没有派出过审查`,
        unjudged >= 3 ? "bad" : "warn",
        "活干完了却不送审，判决就永远不会出现。可在契约卡片上直接发起审查。",
      );
  }
  const stuck = s.reviewers.filter(
    (r) => !r.verdictId && now - Date.parse(r.createdAtUtc) > 3600000,
  ).length;
  if (stuck)
    add(
      "review-stuck",
      "审查超时未出结论",
      `${stuck} 个审查者派出超过 1 小时仍未提交判决`,
      "warn",
      "可能卡住或跑偏了：打开它的会话看一眼，必要时重新派出。",
    );

  // 5. Is the reviewer being steered?
  const notes = s.reviewers.slice(-10);
  if (notes.length) {
    const avg = Math.round(
      notes.reduce((n, r) => n + r.noteLength, 0) / notes.length,
    );
    add(
      "review-notes",
      "给审查者的附言",
      `平均 ${avg} 字（上限 300）`,
      avg > 200 ? "warn" : "ok",
      "附言只该指路。写得越长，越可能在替审查者下结论。",
    );
  }

  // 6. Tombstones: guesses or proof?
  const bound = s.decisions.filter((d) => d.status !== "proposed");
  const overturned = bound.filter((d) => d.status === "superseded").length;
  const unproven = s.decisions.filter(
    (d) => d.status === "active" && !d.basis,
  ).length;
  const proposed = s.decisions.filter((d) => d.status === "proposed").length;
  if (bound.length + proposed) {
    const share = pct(overturned, bound.length);
    add(
      "tombstones",
      "墓碑",
      `被推翻 ${share}%（${overturned}/${bound.length}）· 无依据仍生效 ${unproven} · 待你确认 ${proposed}`,
      share > 40 || unproven > 3 ? "warn" : "ok",
      "推翻率高，说明记下的是猜测而不是结论。",
    );
  }

  // 7. Patrols repeating themselves.
  const repeats = s.schedules.flatMap((sc) =>
    (sc.lastReport?.findings ?? []).filter((f) => (f.repeat ?? 0) >= 3),
  ).length;
  if (s.schedules.length)
    add(
      "patrol-repeats",
      "巡检重复上报",
      `${repeats} 条发现已连续 4 轮以上`,
      repeats > 3 ? "bad" : repeats ? "warn" : "ok",
      "同一个问题反复报而没人处理：要么修掉，要么明确接受。",
    );

  // 8. Work that exists only in a working directory.
  const dirtyActive = s.workers.filter(
    (w) => w.status === "active" && (w.repoDirty ?? 0) > 0,
  ).length;
  const leftBehind = s.workers.filter((w) => w.uncommittedAtClose).length;
  if (dirtyActive + leftBehind)
    add(
      "uncommitted",
      "未提交的工作",
      `进行中 ${dirtyActive} 处 · 关闭时遗留 ${leftBehind} 处`,
      leftBehind ? "bad" : "warn",
      "没提交的成果会随工作区一起消失，也无法被复审。",
    );

  // 9. Repository.
  const r = s.repo;
  if (r && (r.behind || r.error))
    add(
      "repo",
      "主目录",
      r.error ? "检查失败" : `落后主干 ${r.behind} 个提交`,
      r.error || r.behind > 20 ? "bad" : "warn",
      r.dirty || r.ahead
        ? "有本地改动，不会自动同步，需要你处理。"
        : "下次检查会自动跟进。",
    );

  return out;
}
