import { existsSync } from "node:fs";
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

/** Fast-forward is safe only on the default branch, with a clean tree and nothing local to lose. */
export function canFastForward(r: Pick<RepoState, "branch" | "defaultBranch" | "behind" | "ahead" | "dirty">) {
  return (
    r.behind > 0 &&
    r.ahead === 0 &&
    r.dirty === 0 &&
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
    if (opts.autoSync && canFastForward(state)) {
      const before = state.behind;
      await git(root, ["merge", "--ff-only", state.defaultBranch], 30000);
      state.behind = 0;
      state.lastSyncAtUtc = state.checkedAtUtc;
      state.lastSyncResult = `已快进 ${before} 个提交到 ${state.defaultBranch}`;
    }
  } catch (e) {
    state.error = String((e as Error).message).slice(0, 300);
  }
  return state;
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
