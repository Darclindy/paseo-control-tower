import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { RepoState } from "../shared/contracts";

// Repository hygiene is deterministic, so the harness owns it instead of any agent:
// it watches how far the main checkout is behind, fast-forwards only when that is
// provably safe, and tells whether a worker's worktree still holds uncommitted work.

const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

async function git(cwd: string, args: string[], timeout = 15000) {
  const { stdout } = await execCommand("git", args, { cwd, timeout, env });
  return stdout.trim();
}

function norm(p: string) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** `origin/main`, however the remote names its default branch. */
export async function defaultRemoteBranch(root: string) {
  try {
    const ref = await git(root, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    if (ref) return ref;
  } catch {
    // origin/HEAD is not always set; fall through to the common names.
  }
  for (const candidate of ["origin/main", "origin/master"]) {
    try {
      await git(root, ["rev-parse", "--verify", "--quiet", candidate]);
      return candidate;
    } catch {
      // try the next name
    }
  }
  return "";
}

/**
 * Worth attempting a fast-forward of the checked-out default branch. Uncommitted or
 * untracked files do not rule it out: `merge --ff-only` keeps them, and refuses without
 * touching anything when one of them is in the way.
 */
export function canFastForward(r: Pick<RepoState, "branch" | "defaultBranch" | "behind" | "ahead">) {
  return (
    r.behind > 0 &&
    r.ahead === 0 &&
    r.branch !== "" &&
    r.defaultBranch === "origin/" + r.branch
  );
}

/**
 * A bare default-branch name resolves to the local branch, which may be stale.
 * An explicit ref (`refs/heads/main`, `origin/main`, a feature branch) is the caller's choice.
 */
export function remoteBaseRef(baseRef: string, defaultBranch: string) {
  if (!defaultBranch.startsWith("origin/")) return baseRef;
  return baseRef === defaultBranch.slice("origin/".length)
    ? defaultBranch
    : baseRef;
}

export async function inspectRepo(
  root: string,
  opts: { fetch: boolean; autoSync: boolean; previous?: RepoState | null },
): Promise<RepoState | null> {
  if (!root || !existsSync(root)) return null;
  try {
    await git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    return null;
  }
  const state: RepoState = {
    checkedAtUtc: new Date().toISOString(),
    branch: "",
    defaultBranch: "",
    behind: 0,
    ahead: 0,
    dirty: 0,
    lastSyncAtUtc: opts.previous?.lastSyncAtUtc ?? null,
    lastSyncResult: opts.previous?.lastSyncResult ?? "",
    syncBlocked: "",
    error: null,
  };
  try {
    if (opts.fetch) {
      try {
        await git(root, ["fetch", "--quiet", "--prune", "origin"], 45000);
      } catch (e) {
        state.error = "fetch 失败：" + String((e as Error).message).slice(0, 200);
      }
    }
    state.branch = await git(root, ["branch", "--show-current"]);
    state.defaultBranch = await defaultRemoteBranch(root);
    const status = await git(root, ["status", "--porcelain"]);
    state.dirty = status ? status.split("\n").length : 0;
    if (state.defaultBranch) {
      const [ahead, behind] = (
        await git(root, [
          "rev-list",
          "--left-right",
          "--count",
          `HEAD...${state.defaultBranch}`,
        ])
      )
        .split(/\s+/)
        .map(Number);
      state.ahead = ahead || 0;
      state.behind = behind || 0;
    }
    if (opts.autoSync && state.defaultBranch.startsWith("origin/"))
      await syncDefaultBranch(root, state);
  } catch (e) {
    state.error = String((e as Error).message).slice(0, 300);
  }
  return state;
}

const firstLine = (e: unknown) =>
  String((e as Error).message ?? e)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^Command failed/i.test(l))[0]
    ?.slice(0, 200) ?? "";

/** Brings the local default branch up to its remote, wherever the main checkout happens to be. */
async function syncDefaultBranch(root: string, state: RepoState) {
  const remote = state.defaultBranch;
  const main = remote.slice("origin/".length);
  if (state.branch === main) {
    if (!state.behind) return;
    if (state.ahead) {
      state.syncBlocked = `本地 ${main} 有 ${state.ahead} 个未推送的提交，已与 ${remote} 分叉：需要你推送或变基`;
      return;
    }
    const before = state.behind;
    try {
      await git(root, ["merge", "--ff-only", remote], 30000);
    } catch (e) {
      // Git refused because a local file is in the way; nothing was changed.
      state.syncBlocked = `主目录的本地改动挡住了更新（${firstLine(e) || "合并被拒绝"}）：需要你提交、暂存或移走`;
      return;
    }
    state.behind = 0;
    state.lastSyncAtUtc = state.checkedAtUtc;
    state.lastSyncResult = `已快进 ${before} 个提交到 ${remote}`;
    return;
  }
  // The main checkout sits on another branch: move the local default branch itself and
  // leave the working tree alone.
  let ahead = 0,
    behind = 0;
  try {
    [ahead, behind] = (
      await git(root, ["rev-list", "--left-right", "--count", `${main}...${remote}`])
    )
      .split(/\s+/)
      .map(Number);
  } catch {
    return; // no local default branch to keep current
  }
  if (!behind) return;
  if (ahead) {
    state.syncBlocked = `本地 ${main} 有 ${ahead} 个未推送的提交，已与 ${remote} 分叉：需要你推送或变基`;
    return;
  }
  try {
    // A local fetch only fast-forwards, and refuses a branch checked out in any worktree.
    await git(root, ["fetch", "--quiet", ".", `${remote}:${main}`], 30000);
  } catch (e) {
    state.syncBlocked = `本地 ${main} 无法更新（${firstLine(e) || "被拒绝"}）：它可能正被某个 worktree 检出`;
    return;
  }
  state.lastSyncAtUtc = state.checkedAtUtc;
  state.lastSyncResult = `已把本地 ${main} 快进 ${behind} 个提交（主目录停在 ${state.branch || "游离提交"}，工作区未动）`;
}

/** Refreshes remote refs so that work about to start sees what is on the remote now. */
export async function fetchRemote(root: string, timeout = 15000) {
  try {
    await git(root, ["fetch", "--quiet", "--prune", "origin"], timeout);
  } catch (e) {
    console.warn("Control Tower fetch", root, firstLine(e));
  }
}

/**
 * Uncommitted paths and HEAD of a worker's own worktree. Null when the path is the
 * project's main checkout (its dirt may predate the worker) or not a git worktree.
 */
export async function worktreeDelivery(root: string, worktree: string) {
  if (!worktree || !existsSync(worktree)) return null;
  if (root && norm(worktree) === norm(root)) return null;
  try {
    const top = await git(worktree, ["rev-parse", "--show-toplevel"]);
    if (root && norm(top) === norm(root)) return null;
    const status = await git(worktree, ["status", "--porcelain"]);
    const head = await git(worktree, ["rev-parse", "HEAD"]);
    return { dirty: status ? status.split("\n").length : 0, head };
  } catch {
    return null;
  }
}

/** Full SHA of a commit-ish in the project's repository, or "" when there is none. */
export async function resolveCommit(root: string, commit: string) {
  const ref = commit.trim();
  if (!root || !existsSync(root) || !ref || ref.startsWith("-")) return "";
  try {
    return await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    return "";
  }
}

/**
 * A detached checkout of the commit under review, for the reviewer alone: it cannot
 * touch anyone's working directory, and what it judges is exactly that commit.
 * Null when the project is not a git repository (the caller falls back to the workspace).
 */
export async function reviewCheckout(root: string, commit: string, dir: string) {
  if (!root || !existsSync(root)) return null;
  try {
    await git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    return null;
  }
  const ref = commit.trim();
  let sha = "";
  try {
    if (!ref || ref.startsWith("-")) throw Error("bad ref");
    sha = await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    sha = "";
  }
  if (!sha)
    throw Error(
      `在仓库里找不到提交「${commit}」：待审查的内容必须已经提交，且在本项目仓库（含它的 worktree）里可见`,
    );
  mkdirSync(dirname(dir), { recursive: true });
  await git(root, ["worktree", "add", "--detach", dir, sha], 120000);
  const defaultBranch = await defaultRemoteBranch(root);
  let base = "";
  if (defaultBranch) {
    try {
      base = await git(root, ["merge-base", sha, defaultBranch]);
    } catch {
      base = "";
    }
  }
  // Already on the default branch: there is no fork point to diff against.
  if (base === sha) base = "";
  return { path: dir, sha, base, defaultBranch };
}

export async function removeReviewCheckout(root: string, dir: string) {
  if (!root || !existsSync(root)) return;
  if (existsSync(dir)) await git(root, ["worktree", "remove", "--force", dir], 60000);
  await git(root, ["worktree", "prune"]);
}

/**
 * How much a delivered commit changed: against `startCommit` when given (the Worker's own
 * delta on a shared integration branch), otherwise against where the branch left the default branch.
 */
export async function changeSize(
  worktree: string,
  head: string,
  startCommit?: string | null,
) {
  try {
    if (!head) return null;
    let base = "";
    if (startCommit) {
      const resolvedStart = await resolveCommit(worktree, startCommit);
      if (resolvedStart) {
        if (resolvedStart === head) return { files: 0, lines: 0 };
        base = resolvedStart;
      }
    }
    if (!base) {
      const remote = await defaultRemoteBranch(worktree);
      if (!remote) return null;
      base = await git(worktree, ["merge-base", head, remote]);
    }
    if (!base || base === head) return { files: 0, lines: 0 };
    const stat = await git(worktree, ["diff", "--shortstat", `${base}..${head}`]);
    const n = (re: RegExp) => Number(stat.match(re)?.[1] ?? 0);
    return {
      files: n(/(\d+) files? changed/),
      lines: n(/(\d+) insertions?/) + n(/(\d+) deletions?/),
    };
  } catch {
    return null;
  }
}

/** Whether a commit is already reachable from the default branch (or HEAD when there is no remote). */
export async function isCommitMerged(
  root: string,
  commit: string,
): Promise<boolean | null> {
  const sha = commit.trim();
  if (!root || !existsSync(root) || !sha || sha.startsWith("-")) return null;
  try {
    const target = (await defaultRemoteBranch(root)) || "HEAD";
    const resolved = await git(root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    if (!resolved) return null;
    try {
      await git(root, ["merge-base", "--is-ancestor", resolved, target]);
      return true;
    } catch {
      return false;
    }
  } catch {
    return null;
  }
}

/**
 * Whether every commit in a worktree is already reachable from at least one OTHER local
 * or origin branch in the repository (e.g. merged into an integration branch or main, or
 * a zero-commit branch sitting on its base branch). False when the worktree holds any
 * unique unmerged leaf commit or cannot be verified.
 */
export async function isWorktreeIntegrated(
  root: string,
  worktree: string,
  head?: string | null,
): Promise<boolean> {
  if (!root || !worktree || !existsSync(root) || !existsSync(worktree)) return false;
  if (norm(worktree) === norm(root)) return false;
  try {
    const resolved =
      (head ? await resolveCommit(root, head) : "") ||
      (await git(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]));
    if (!resolved) return false;
    const wtBranch = await git(worktree, ["branch", "--show-current"]);
    const out = await git(root, [
      "for-each-ref",
      "--format=%(refname)",
      `--contains=${resolved}`,
      "refs/heads/",
      "refs/remotes/origin/",
    ]);
    if (!out) return false;
    const ownLocal = wtBranch ? `refs/heads/${wtBranch}` : "";
    const ownRemote = wtBranch ? `refs/remotes/origin/${wtBranch}` : "";
    const otherRefs = out
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (r) =>
          r &&
          r !== "refs/remotes/origin/HEAD" &&
          r !== ownLocal &&
          r !== ownRemote,
      );
    return otherRefs.length > 0;
  } catch {
    return false;
  }
}
