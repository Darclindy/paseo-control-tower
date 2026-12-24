import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  userOnlyOps,
  toolInputs,
  stateSchema,
  verdictSchema,
  configSchema,
  contractSchema,
  actionSchema,
  scheduleRecordSchema,
  type State,
} from "../shared/contracts";
import { z } from "zod";
import {
  apply,
  empty,
  extractInlineContractRequest,
  instructions,
  overdue,
  brief,
  compactStatus,
  workerView,
  MAX_CLOSED,
} from "./model";
import { normalizeAuditPath } from "./audit";
import {
  filterSchedulesForRoot,
  mergeScheduleRecord,
  formatScheduleAlert,
  resolveRunFailure,
  shouldNotifyChief,
} from "./schedules";
import { Store } from "./store";
import { buildInbox, isVisibleProject } from "../shared/inbox";
import { execFileSync } from "node:child_process";
import {
  classifyReport,
  dedupeFindings,
  fingerprint,
  isBlockingFinding,
  isUnsupportedReviewerProvider,
  lockBlockers,
  rankToolCapableProviders,
  scopedWorkersSinceLastReview,
  shouldAutoFix,
  shouldAutoReview,
  worthWaking,
} from "./governance";
import {
  canFastForward,
  changeSize,
  inspectRepo,
  isCommitMerged,
  isWorktreeIntegrated,
  remoteBaseRef,
  removeReviewCheckout,
  reviewCheckout,
  worktreeDelivery,
} from "./repo";
import { existsSync, readFileSync } from "node:fs";
import {
  contractText,
  draftText,
  recheckBrief,
  reviewBrief,
  reviewerMode,
  verdictText,
  workerBrief,
  fixBrief,
  workerContractText,
} from "./governance";
const cfg = configSchema.parse({});
const register = {
  op: "register_worker",
  data: {
    agentId: "worker",
    worktree: "tree/A",
    track: "t",
    goal: "review",
    leases: ["DB/Orders"],
  },
};
function act(s: State, input: unknown) {
  apply(s, actionSchema.parse(input), cfg);
}
function chief() {
  const s = empty("one");
  act(s, { op: "crown", agentId: "a", label: "A" });
  return s;
}
test("role changes preserve counters and reject stale resignation", () => {
  const s = chief();
  s.chief!.turns = 10;
  act(s, { op: "crown", agentId: "a", label: "again" });
  assert.equal(s.chief!.turns, 10);
  assert.throws(() => act(s, { op: "off", agentId: "other" }));
  assert.throws(() =>
    act(s, { op: "register_worker", data: { ...register.data, agentId: "a" } }),
  );
});
test("exclusive leases include worktree, nested paths and case aliases", () => {
  const s = chief();
  act(s, register);
  for (const [worktree, leases] of [
    ["different", ["db/orders/2024"]],
    ["tree/a", ["else"]],
    ["different", ["DB"]],
  ] as const) {
    assert.throws(
      () =>
        act(s, {
          op: "register_worker",
          data: { ...register.data, agentId: "b", worktree, leases },
        }),
      /冲突/,
    );
  }
  act(s, {
    op: "close_worker",
    data: { workerId: s.workers[0].workerId, summary: "done" },
  });
  act(s, register);
  assert.equal(s.workers.length, 2);
});
test("hook instructions observe actual role; only compactions force a handoff", () => {
  const s = chief();
  act(s, register);
  assert.match(instructions(s, "worker"), /DB\/Orders/);
  assert.match(instructions(s, "a"), /只做决策/);
  // Turns are reference only: plugin notifications are turns too.
  s.chief!.turns = 150;
  assert.equal(overdue(s.chief!), false);
  assert.doesNotMatch(instructions(s, "a"), /换班/);
  s.chief!.compactCount = cfg.maxCompacts - 1;
  assert.match(instructions(s, "a"), /接近/);
  s.chief!.compactCount = cfg.maxCompacts;
  assert.match(instructions(s, "a"), /必须换班/);
  assert.throws(() => act(s, register), /水位/);
  s.chief!.compactCount = 0;
  // Time in office alone no longer forces a handoff.
  assert.equal(overdue(s.chief!, Date.now() + 25 * 3600000), false);
});
test("normalizeAuditPath resolves repo-relative paths across platforms", () => {
  assert.equal(
    normalizeAuditPath("C:\\repo", "C:\\repo\\docs\\audits\\r.md"),
    "docs/audits/r.md",
  );
  assert.equal(
    normalizeAuditPath("/repo", "/repo/docs/audits/r.md"),
    "docs/audits/r.md",
  );
});
test("state transactions survive restart and publish only committed changes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ct-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  let commits = 0;
  store.events.on("one", () => commits++);
  store.update("one", (s) => act(s, register));
  assert.throws(() =>
    store.update("one", (s) => {
      s.root = "bad";
      act(s, {
        op: "register_worker",
        data: { ...register.data, agentId: "worker_conflict" },
      });
    }),
  );
  assert.equal(new Store(root).read("one").root, "");
  assert.equal(commits, 1);
  assert.deepEqual(store.read("two").workers, []);
});
test("brief carries decisions and outstanding work", () => {
  const s = chief();
  act(s, {
    op: "add_decision",
    data: { verdict: "v", evidence: "log", ban: "repeat" },
  });
  act(s, register);
  assert.match(brief(s), /repeat/);
  assert.match(brief(s), /DB\/Orders/);
});

test("registered hooks, native tools, dispatcher and handoff share workspace authority", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-host-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        values: {
          ...cfg,
          maxCompacts: 2,
        },
      }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
    notifications: {
      send: async (n: { title: string }) => {
        notes.push(n);
      },
    },
  } as unknown as PluginServerContext);
  t.after(stop);
  const sent: string[] = [],
    send = async (text: string) => {
      sent.push(text);
    };
  const notes: { title: string }[] = [];
  let compactedTurn = "";
  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { provider: "test", model: "model" },
          }),
          workspaceId: "w",
          send,
          timeline: {
            refetch: async () => ({
              entries: compactedTurn
                ? [
                    {
                      turnId: compactedTurn,
                      item: { type: "compaction", status: "completed" },
                    },
                  ]
                : [],
            }),
          },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ workspaceDirectory: home }),
          agents: {
            create: async ({ agentId }: { agentId: string }) => ({
              id: agentId,
              send,
            }),
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const open = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "chief",
        purpose: "interactive",
        tools: [],
      },
    },
    ctx,
  );
  assert.equal(open.tools.length, 13);
  assert.match(open.appendSystemPrompt.join(" "), /只做决策/);
  const invoke = (name: string, agentId: string, data: unknown) =>
    open.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId: "w" } });
  await assert.rejects(
    invoke("ct_add_decision", "stranger", {
      verdict: "v",
      ban: "b",
      evidence: "e",
    }),
    /大管家/,
  );
  await invoke("ct_register_worker", "worker", register.data);
  const start = hooks.get("agent.turn.before")!;
  for (const turnId of ["one", "one", "two"])
    await start({ agent: { id: "chief", workspaceId: "w" }, turnId });
  const status = await rpc({ op: "get_status", data: {} });
  assert.equal(status.state.chief.turns, 2);
  assert.equal(status.state.chief.handoffRequired, false);
  const end = hooks.get("agent.turn.after")!;
  // First compaction: the Chief keeps its seat and is handed the ledger's facts.
  compactedTurn = "two";
  await end({ agent: { id: "chief", workspaceId: "w" }, turnId: "two" }, ctx);
  await end({ agent: { id: "chief", workspaceId: "w" }, turnId: "two" }, ctx);
  const afterOne = await rpc({ op: "get_status", data: {} });
  assert.equal(afterOne.state.chief.agentId, "chief");
  assert.equal(afterOne.state.chief.compactCount, 1);
  assert.equal(sent.filter((m) => /上下文刚被压缩/.test(m)).length, 1);
  assert.match(sent.at(-1)!, /DB\/Orders/);
  // Second compaction reaches the limit: Control Tower rotates on its own.
  compactedTurn = "three";
  await end({ agent: { id: "chief", workspaceId: "w" }, turnId: "three" }, ctx);
  const auto = await rpc({ op: "get_status", data: {} });
  assert.notEqual(auto.state.chief.agentId, "chief");
  assert.equal(auto.state.generation, 2);
  assert.equal(auto.state.chief.compactCount, 0);
  assert.match(sent.at(-1)!, /交接简报/);
  assert.deepEqual(notes.map((n) => n.title), ["大管家已自动换班"]);
  const result = await rpc({ op: "rotate", agentId: auto.state.chief.agentId });
  assert.notEqual(result.state.chief.agentId, auto.state.chief.agentId);
  assert.equal(result.state.chief.turns, 0);
  assert.match(sent.at(-1)!, /交接简报/);
  // The successor starts from the ledger: no pointer back into the old conversation.
  assert.equal(sent.at(-1)!.includes(auto.state.chief.agentId), false);
  assert.doesNotMatch(sent.at(-1)!, /回溯前任/);
  assert.equal(result.state.workers[0].status, "active");
});

test("project-scoped sharing allows cross-worktree workers, custom alertId, self status, push-audit ack and zero prompt pollution without chief", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-proj-")),
    repo = mkdtempSync(join(tmpdir(), "ct-repo-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  // Write a push-delivered audit file in repo
  const auditRel = "docs/2026-01-01_audit.md";
  writeFileSync(join(repo, "2026-01-01_audit.md"), "PREMISE_ALERT\n");
  const { createHash } = await import("node:crypto");
  const expectedSha = createHash("sha256")
    .update("PREMISE_ALERT\n")
    .digest("hex");

  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const workspaces: Record<
    string,
    { id: string; projectId: string; projectRootPath: string; workspaceDirectory: string }
  > = {
    wks_main: {
      id: "wks_main",
      projectId: "prj_demo",
      projectRootPath: repo,
      workspaceDirectory: repo,
    },
    wks_wt1: {
      id: "wks_wt1",
      projectId: "prj_demo",
      projectRootPath: repo,
      workspaceDirectory: join(repo, ".wt1"),
    },
    wks_other: {
      id: "wks_other",
      projectId: "prj_other",
      projectRootPath: home,
      workspaceDirectory: home,
    },
  };
  const agents: Record<string, { workspaceId: string; status: string }> = {
    chief1: { workspaceId: "wks_main", status: "idle" },
    worker1: { workspaceId: "wks_wt1", status: "running" },
    reviewer1: { workspaceId: "wks_wt1", status: "running" },
    outsider: { workspaceId: "wks_other", status: "idle" },
  };
  const sent: string[] = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (agentId: string) => ({
          get workspaceId() {
            return agents[agentId]?.workspaceId ?? null;
          },
          archivedAt: null,
          refresh: async () =>
            agents[agentId]
              ? {
                  agent: {
                    provider: "test",
                    model: "m",
                    status: agents[agentId].status,
                    archivedAt: null,
                  },
                }
              : null,
          send: async (text: string) => {
            sent.push(text);
          },
        }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => workspaces[wsId] ?? null,
          agents: {
            create: async ({ agentId }: { agentId: string }) => {
              agents[agentId] = { workspaceId: wsId, status: "idle" };
              return {
                id: agentId,
                send: async (text: string) => {
                  sent.push(text);
                },
              };
            },
          },
        }),
      },
    },
  };

  // 1. Before any chief is crowned, unrelated workspace receives NO injected prompt
  const unpoluted = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "wks_other",
        agentId: "outsider",
        purpose: "interactive",
        tools: [],
      },
    },
    ctx,
  );
  assert.equal(unpoluted, undefined);

  // 2. Crown chief in main workspace
  const rpc = (workspaceId: string, action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId, action: actionSchema.parse(action) },
      ctx,
    );
  const crowned = await rpc("wks_main", {
    op: "crown",
    agentId: "chief1",
    label: "Chief-Demo",
  });
  assert.equal(crowned.state.workspaceId, "project:prj_demo");
  assert.equal(crowned.state.chief.workspaceId, "wks_main");
  assert.match(sent.at(-1)!, /你已就任本项目大管家/);

  // 3. A session the Chief spawned in a worktree -> gets read-only exemption prompt
  const wtOpen = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "wks_wt1",
        agentId: "reviewer1",
        purpose: "interactive",
        tools: [],
        labels: { "paseo.parent-agent-id": "chief1" },
      },
    },
    ctx,
  );
  assert.match(wtOpen.appendSystemPrompt.join("\n"), /只读任务.*无需登记独占租约/);

  const invoke = (
    name: string,
    agentId: string,
    workspaceId: string,
    data: unknown,
  ) =>
    wtOpen.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId } });

  // 4. Chief registers cross-worktree worker1 -> succeeds! Outsider from another project -> rejected!
  await invoke("ct_register_worker", "chief1", "wks_main", {
    agentId: "worker1",
    track: "backend",
    goal: "backfill",
    worktree: join(repo, ".wt1"),
    leases: ["db_migration"],
  });
  await assert.rejects(
    invoke("ct_register_worker", "chief1", "wks_main", {
      agentId: "outsider",
      track: "x",
      goal: "bad",
      worktree: home,
      leases: ["other"],
    }),
    /不属于当前项目/,
  );

  // 5. Worker-1 checks ct_get_status from its worktree -> sees self.role === "worker" and its workerId
  const workerStatus = await invoke("ct_get_status", "worker1", "wks_wt1", {});
  assert.equal(workerStatus.structuredContent.self.role, "worker");
  assert.equal(workerStatus.structuredContent.self.agentId, "worker1");
  assert.ok(workerStatus.structuredContent.self.worker.workerId);
  // Status is data only; the role text lives in the system prompt.
  assert.doesNotMatch(workerStatus.text, /无需重复调用/);
  assert.doesNotThrow(() => JSON.parse(workerStatus.text));

  const chiefCompact = await invoke("ct_get_status", "chief1", "wks_main", {});
  assert.equal(chiefCompact.structuredContent.self.role, "chief");
});

test("legacy workspace state migrates seamlessly to project scope", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ct-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.update("wks_old", (s) => {
    s.root = "C:\\repo";
    act(s, { op: "crown", agentId: "chief_old", label: "OldChief" });
    act(s, {
      op: "add_decision",
      data: { verdict: "v1", evidence: "e1", ban: "b1" },
    });
  });
  assert.equal(store.migrate("wks_old", "project:prj_1", "C:\\repo"), true);
  const migrated = store.read("project:prj_1");
  assert.equal(migrated.workspaceId, "project:prj_1");
  assert.equal(migrated.chief?.agentId, "chief_old");
  assert.equal(migrated.chief?.workspaceId, "wks_old");
  assert.equal(migrated.decisions.length, 1);
});

test("rotate inherits mode/thinking, detects AGENTS.md, carries recentClosedWorkers & handoffNotes, avoids duplicate instructions, and retires previous chief", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-rot-")),
    repo = mkdtempSync(join(tmpdir(), "ct-rot-repo-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  writeFileSync(join(repo, "AGENTS.md"), "# Project Norms\n");
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const created: Array<{
    agentId: string;
    title: string;
    config: Record<string, unknown>;
  }> = [];
  const archived: string[] = [];
  const pinned: Array<{ workspaceId: string; value: boolean }> = [];
  const sent: Array<{ agentId: string; text: string }> = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (agentId: string) => ({
          workspaceId: "wks_main",
          archivedAt: null,
          status: "running",
          refresh: async () => ({
            agent: {
              provider: "antigravity",
              model: "gemini-4-neon",
              currentModeId: "full-access",
              thinkingOptionId: "high",
              status: "idle",
              archivedAt: null,
            },
          }),
          send: async (text: string) => {
            sent.push({ agentId, text });
          },
          archive: async () => {
            archived.push(agentId);
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          refresh: async () => ({
            id: workspaceId,
            projectId: "prj_rot",
            projectRootPath: repo,
            workspaceDirectory: repo,
          }),
          setPinned: async (value: boolean) => {
            pinned.push({ workspaceId, value });
            return { pinned: value };
          },
          agents: {
            create: async (opts: {
              agentId: string;
              title: string;
              config: Record<string, unknown>;
            }) => {
              created.push(opts);
              return {
                id: opts.agentId,
                send: async (text: string) => {
                  sent.push({ agentId: opts.agentId, text });
                },
              };
            },
          },
        }),
      },
    },
  };

  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "wks_main", action: actionSchema.parse(action) },
      ctx,
    );

  await rpc({ op: "crown", agentId: "chief_1", label: "Chief-1" });
  assert.match(sent.at(-1)!.text, /AGENTS\.md/);
  assert.deepEqual(pinned, [{ workspaceId: "wks_main", value: true }]);

  // Register and close one worker so it appears in recentClosedWorkers
  await rpc({
    op: "register_worker",
    data: {
      agentId: "w_done",
      track: "ops",
      goal: "Deploy release v1.2.0",
      worktree: repo,
      leases: ["staging_deploy"],
    },
  });
  const afterReg = await rpc({ op: "get_status", data: {} });
  await rpc({
    op: "close_worker",
    data: {
      workerId: afterReg.state.workers[0].workerId,
      summary: "v1.2.0 deployed, health checks 100% green",
    },
  });

  // Rotate with archivePrevious: true
  const rotated = await rpc({
    op: "rotate",
    agentId: "chief_1",
    archivePrevious: true,
    notes: "这是用户亲手写给下一任的话",
  });
  assert.equal(rotated.state.generation, 2);
  assert.equal(rotated.state.previousChiefAgentId, "chief_1");
  assert.equal(rotated.state.handoffNotes, "");
  assert.equal(created.length, 1);
  assert.equal(created[0].title, "Chief #2 · Control Tower");
  assert.equal(created[0].config.modeId, "full-access");
  assert.equal(created[0].config.thinkingOptionId, "high");
  assert.deepEqual(archived, ["chief_1"]);
  assert.deepEqual(pinned, [
    { workspaceId: "wks_main", value: true },
    { workspaceId: "wks_main", value: true },
  ]);

  // Handover message has brief + AGENTS.md + notes + recentClosedWorkers, and does NOT duplicate role instructions
  const handoffMsg = sent.at(-1)!.text;
  assert.match(handoffMsg, /第 2 任大管家接班指引/);
  assert.match(handoffMsg, /AGENTS\.md/);
  // Only what the user typed at rotation is passed on.
  assert.match(handoffMsg, /这是用户亲手写给下一任的话/);
  assert.doesNotMatch(handoffMsg, /用户偏好大白话汇报/);
  assert.match(handoffMsg, /health checks 100% green/);
  assert.doesNotMatch(handoffMsg, /你是本项目的【大管家/);

  // Retired chief gets explicit stand-down instruction if woken by stale callbacks
  assert.match(instructions(rotated.state, "chief_1"), /上一任大管家.*交班卸任/);
});

test("schedule output parser, failed-run merge, and ct_submit_report chief routing form a closed loop", async (t) => {
  const failedMerged = mergeScheduleRecord(
    {
      id: "sched-ops",
      name: "ops-health-4h",
      cadence: { expression: "0 */4 * * *", timezone: "Asia/Shanghai" },
      target: { config: { provider: "provider-a", model: "model-x", cwd: "C:\\repo" } },
      status: "active",
      runs: [
        {
          id: "run-fail-1",
          status: "failed",
          error: "Scheduled agent was canceled",
          startedAt: "2026-01-01T12:00:00Z",
          endedAt: "2026-01-01T12:09:00Z",
        },
      ],
    },
    undefined,
    "C:\\repo",
  );
  assert.equal(failedMerged.lastReport?.verdict, "FAILED");
  assert.match(failedMerged.lastReport?.findings[0]?.detail ?? "", /was canceled/);

  // Re-syncing the same run preserves human edits on findings
  const edited = {
    ...failedMerged,
    lastReport: {
      ...failedMerged.lastReport!,
      findings: [
        {
          ...failedMerged.lastReport!.findings[0],
          title: "已确认人工插话导致的误报",
          status: "dismissed" as const,
        },
      ],
    },
  };
  const reMerged = mergeScheduleRecord(
    {
      id: "sched-ops",
      name: "ops-and-sanity-4h",
      status: "active",
      runs: [{ id: "run-fail-1", status: "failed", error: "Scheduled agent was canceled" }],
    },
    edited,
    "C:\\repo",
  );
  assert.equal(reMerged.lastReport?.findings[0]?.status, "dismissed");
  assert.equal(reMerged.lastReport?.findings[0]?.title, "已确认人工插话导致的误报");

  // Live tool flow: scheduled agent gets patrol prompt, calls ct_submit_report, notifies active Chief
  const home = mkdtempSync(join(tmpdir(), "ct-sched-")),
    repo = mkdtempSync(join(tmpdir(), "ct-sched-repo-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const sent: Array<{ agentId: string; text: string }> = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (agentId: string) => ({
          workspaceId: "wks_main",
          archivedAt: null,
          status: "idle",
          refresh: async () => ({
            agent: { provider: "test", model: "m", status: "idle", archivedAt: null },
          }),
          send: async (text: string) => {
            sent.push({ agentId, text });
          },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "wks_main",
            projectId: "prj_sched",
            projectRootPath: repo,
            workspaceDirectory: repo,
          }),
          agents: { create: async () => ({ id: "x", send: async () => {} }) },
        }),
      },
    },
  };

  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "wks_main", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief_live", label: "Chief" });

  // Open scheduled agent session with schedule labels
  const schedOpen = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "wks_main",
        agentId: "patrol_agent",
        purpose: "interactive",
        labels: {
          "paseo.schedule-id": "a8a119bc",
          "paseo.schedule-run": "run-xyz",
        },
        tools: [],
      },
    },
    ctx,
  );
  assert.match(schedOpen.appendSystemPrompt.join("\n"), /ct_submit_report/);
  assert.match(schedOpen.appendSystemPrompt.join("\n"), /无需调用 ct_register_worker/);

  // Scheduled agent calls ct_submit_report with structured JSON findings (allowed without Chief role!)
  const submitTool = schedOpen.tools.find(
    (tool: { name: string }) => tool.name === "ct_submit_report",
  );
  await submitTool.execute(
    {
      verdict: "CRITICAL",
      summary: "发现服务延迟超过 2.5s 红线",
      findings: [
        {
          id: "api-latency",
          severity: "critical",
          category: "ops",
          title: "核心接口延迟略超 2.5 秒红线",
          detail: "实测中位延迟 2.68 秒，比 2.5 秒及格线慢了 0.18 秒",
          suggestion: "调整轮询间隔至 1.0 秒并复测",
        },
        {
          id: "monitor-empty",
          severity: "warning",
          category: "ops",
          title: "健康监控项尚未初始化",
          detail: "监控面板当前为空壳",
          suggestion: "运行初始化脚本补齐监控探针",
        },
      ],
      reportPath: join(repo, "docs/audits/LATEST_REPORT.md"),
    },
    { ...ctx, agent: { id: "patrol_agent", workspaceId: "wks_main" } },
  );

  // Active Chief automatically notified with plain-language structured findings!
  const notify = sent.find(
    (m) => m.agentId === "chief_live" && m.text.includes("定时巡检汇报"),
  );
  assert.ok(notify);
  assert.match(notify!.text, /核心接口延迟略超 2\.5 秒红线/);
  assert.match(notify!.text, /建议：调整轮询间隔至 1\.0 秒/);

  // Chief prompt enforces plain-language reporting rules
  const st0 = await rpc({ op: "get_status", data: {} });
  const chiefPrompt = instructions(st0.state, "chief_live");
  assert.match(chiefPrompt, /默认说人话/);
  assert.match(chiefPrompt, /禁止裸抛内部 ID/);
  assert.match(chiefPrompt, /数字必带人话参照系/);

  // Dismiss second finding and ack report
  await rpc({
    op: "manage_schedule",
    data: {
      action: "set_finding_status",
      scheduleId: "a8a119bc",
      findingId: "monitor-empty",
      status: "dismissed",
    },
  });

  const st = await rpc({ op: "get_status", data: {} });
  assert.equal(st.state.schedules.length, 1);
  assert.equal(st.state.schedules[0].lastReport.source, "tool");
  assert.equal(
    st.state.schedules[0].lastReport.reportPath,
    "docs/audits/LATEST_REPORT.md",
  );
  assert.equal(st.state.schedules[0].lastReport.findings[0].title, "核心接口延迟略超 2.5 秒红线");
  assert.equal(st.state.schedules[0].lastReport.findings[1].status, "dismissed");

  await rpc({
    op: "manage_schedule",
    data: { action: "ack_report", scheduleId: "a8a119bc" },
  });
  const afterAck = await rpc({ op: "get_status", data: {} });
  assert.equal(afterAck.state.schedules[0].lastReport.acked, true);
});

test("decision tombstones support ADR active/superseded lifecycle, auto-assign legacy IDs, and keep brief/status lean", () => {
  const s = chief();
  act(s, {
    op: "add_decision",
    data: {
      track: "backend",
      verdict: "暂停旧队列同步，等待新架构压测结论",
      evidence: "bench_comparison.md",
      ban: "压测出结论前禁止大规模回填旧表",
    },
  });
  assert.equal(s.decisions[0].decisionId, "DEC-1");
  assert.equal(s.decisions[0].status, "active");

  // New decision supersedes DEC-1 atomically
  act(s, {
    op: "add_decision",
    data: {
      track: "backend",
      verdict: "正式切向事件流架构，永久放弃旧同步表",
      evidence: "summary_report.md",
      ban: "不再投入旧同步表与历史脚本重构",
      supersedes: ["DEC-1"],
    },
  });
  assert.equal(s.decisions.length, 2);
  assert.equal(s.decisions[0].status, "superseded");
  assert.equal(s.decisions[0].supersededBy, "DEC-2");
  assert.equal(s.decisions[1].decisionId, "DEC-2");
  assert.equal(s.decisions[1].status, "active");

  // Handoff brief only includes active decisions (excludes superseded DEC-1 ban)
  const handoff = brief(s);
  assert.match(handoff, /DEC-2/);
  assert.doesNotMatch(handoff, /压测出结论前禁止大规模回填旧表/);
  assert.match(handoff, /"supersededDecisionsCount": 1/);

  // Direct supersede_decision & restore_decision
  act(s, {
    op: "supersede_decision",
    data: { decisionId: "DEC-2", reason: "范式已冻结" },
  });
  assert.equal(s.decisions[1].status, "superseded");
  assert.equal(s.decisions[1].supersededReason, "范式已冻结");

  act(s, { op: "restore_decision", decisionId: "DEC-2" });
  assert.equal(s.decisions[1].status, "active");
  assert.equal(s.decisions[1].supersededReason, null);
});

test("tower.overview subscription streams all host Chiefs live and deduplicates migrated legacy files", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-ov-")),
    repo = mkdtempSync(join(tmpdir(), "ct-ov-repo-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  const handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: () => {},
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          workspaceId: "wks_1",
          archivedAt: null,
          status: "idle",
          refresh: async () => ({
            agent: { provider: "test", model: "m", status: "idle", archivedAt: null },
          }),
          send: async () => {},
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "wks_1",
            projectId: "prj_alpha",
            projectRootPath: repo,
            workspaceDirectory: repo,
          }),
        }),
      },
    },
  };

  const events: State[][] = [];
  const ac = new AbortController();
  const subDone = handlers.get("tower.overview")!(
    {},
    {
      ...ctx,
      signal: ac.signal,
      push: async (items: State[]) => {
        events.push(items);
      },
    },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(events.length, 1);
  assert.equal(events[0].length, 0);

  await handlers.get("tower.control")!(
    {
      workspaceId: "wks_1",
      action: actionSchema.parse({
        op: "crown",
        agentId: "chief_alpha",
        label: "Alpha Chief",
      }),
    },
    ctx,
  );
  await new Promise((r) => setTimeout(r, 15));
  ac.abort();
  await subDone;

  assert.ok(events.length >= 2);
  const latest = events[events.length - 1];
  assert.equal(latest.length, 1);
  assert.equal(latest[0].chief?.agentId, "chief_alpha");
});

test("host preferences inject softly into chief only and hot-reload via ct_get_status", async (t) => {
  const s = chief();
  act(s, register);

  const hostPref = "检查类工作优先派给 Codex GPT，复杂编码优先派给 Claude";
  const chiefPrompt = instructions(s, "a", { hostPreferences: hostPref });
  assert.match(chiefPrompt, /软性参考/);
  assert.match(chiefPrompt, /Codex GPT/);

  // Must NOT leak into worker, observer, or scheduled patrol prompts
  const workerPrompt = instructions(s, "worker", { hostPreferences: hostPref });
  assert.doesNotMatch(workerPrompt, /软性参考/);
  assert.doesNotMatch(workerPrompt, /Codex GPT/);

  const observerPrompt = instructions(s, "random_agent", {
    hostPreferences: hostPref,
  });
  assert.doesNotMatch(observerPrompt, /软性参考/);

  const patrolPrompt = instructions(s, "patrol_agent", {
    scheduleId: "sched_1",
    hostPreferences: hostPref,
  });
  assert.doesNotMatch(patrolPrompt, /软性参考/);

  // Live hook & ct_get_status hot-reload check
  const home = mkdtempSync(join(tmpdir(), "ct-pref-")),
    repo = mkdtempSync(join(tmpdir(), "ct-pref-repo-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  const hostCfg = configSchema.parse({
    chiefPreferences: hostPref,
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: hostCfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          workspaceId: "wks_p",
          archivedAt: null,
          status: "idle",
          refresh: async () => ({
            agent: { provider: "test", model: "m", status: "idle", archivedAt: null },
          }),
          send: async () => {},
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "wks_p",
            projectId: "prj_pref",
            projectRootPath: repo,
            workspaceDirectory: repo,
          }),
        }),
      },
    },
  };

  await handlers.get("tower.control")!(
    {
      workspaceId: "wks_p",
      action: actionSchema.parse({
        op: "crown",
        agentId: "chief_p",
        label: "Chief-P",
      }),
    },
    ctx,
  );

  const openChief = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "wks_p",
        agentId: "chief_p",
        purpose: "interactive",
        tools: [],
        appendSystemPrompt: [],
      },
    },
    ctx,
  );
  assert.match(openChief.appendSystemPrompt.join("\n"), /Codex GPT/);

  const getStatusTool = openChief.tools.find(
    (tool: { name: string }) => tool.name === "ct_get_status",
  );
  const chiefStatus = await getStatusTool.execute(
    {},
    { ...ctx, agent: { id: "chief_p", workspaceId: "wks_p" } },
  );
  assert.match(chiefStatus.text, /"userPreferences"/);
  assert.match(chiefStatus.text, /Codex GPT/);

  const observerStatus = await getStatusTool.execute(
    {},
    { ...ctx, agent: { id: "other_agent", workspaceId: "wks_p" } },
  );
  assert.doesNotMatch(observerStatus.text, /"userPreferences"/);
});

test("schedule kind persists across merges, formatScheduleAlert truncates at 5 findings, and brief keeps handoffNotes deduplicated", () => {
  const legacy = scheduleRecordSchema.parse({
    scheduleId: "sched_legacy",
    name: "health-2h",
    tier: "meta",
  });
  assert.equal(legacy.kind, "patrol");

  const s = chief();
  s.schedules.push({
    ...legacy,
    scheduleId: "sched_meta",
    name: "meta-audit-3d",
  });
  act(s, {
    op: "manage_schedule",
    data: { action: "update", scheduleId: "sched_meta", kind: "job" },
  });
  assert.equal(s.schedules[0].kind, "job");

  const merged = mergeScheduleRecord(
    {
      id: "sched_meta",
      name: "meta-audit-3d",
      cadence: { expression: "0 11 */3 * *", timezone: "Asia/Shanghai" },
      status: "active",
    },
    s.schedules[0],
    "/repo",
  );
  assert.equal(merged.kind, "job");

  const chiefInstr = instructions(s, "a");
  assert.match(chiefInstr, /复杂度与测试盲区/);
  s.schedules[0].kind = "patrol";
  const patrolInstr = instructions(s, "meta_runner", {
    scheduleId: "sched_meta",
  });
  assert.match(patrolInstr, /定时巡检/);
  assert.doesNotMatch(patrolInstr, /独立外部监理/);

  const sixFindings = Array.from({ length: 6 }, (_, i) => ({
    id: `f-${i + 1}`,
    severity: "warning" as const,
    category: "collab",
    title: `发现项 ${i + 1}`,
    detail: `详情 ${i + 1}`,
    suggestion: "",
    status: "open" as const,
  }));
  const alert = formatScheduleAlert({
    name: "health-2h",
    verdict: "WARNING",
    summary: "延迟升高",
    findings: sixFindings,
    reportPath: null,
    error: null,
  });
  assert.match(alert, /定时巡检汇报/);
  assert.match(alert, /5\. \[warning\/collab·新\] 发现项 5/);
  assert.doesNotMatch(alert, /6\. \[warning\/collab·新\] 发现项 6/);

  // brief() includes handoffNotes once in the prose header, not duplicated inside JSON
  const handoffText = brief(s, {
    handoffNotes: "UNIQUE_INFLIGHT_CONTEXT_NOTE",
  });
  const occurrences = handoffText.split("UNIQUE_INFLIGHT_CONTEXT_NOTE").length - 1;
  assert.equal(occurrences, 1);
  assert.doesNotMatch(handoffText, /"handoffNotes":/);
  // Notes the outgoing Chief stored for itself are not handed to the successor.
  s.handoffNotes = "CHIEF_SELF_NOTE";
  assert.doesNotMatch(brief(s), /CHIEF_SELF_NOTE/);
});

// ---- Governance: intent contract, verdicts, repo hygiene ----
const fields = {
  goal: "让排序更贴近真实热度",
  boundary: "线上 serving 人群，每 5 分钟一个周期",
  evidence: [
    { id: "E1", text: "top-30 的 3h 增长高于现网", noopFails: true },
    { id: "E2", text: "安全拦截率不回退" },
  ],
  redLines: ["不得放宽安全阈值"],
};
function contracted() {
  const s = chief();
  // The contract process starts with the user's /contract.
  act(s, { op: "start_contract", requirement: "让排序更贴近真实热度" });
  apply(s, actionSchema.parse({ op: "draft_contract", data: { track: "t", ...fields } }), cfg, {
    callerAgentId: "a",
  });
  return s;
}
const passing = {
  track: "t",
  summary: "ok",
  criteria: [
    { evidenceId: "E1", result: "pass", measured: "481", baseline: "461" },
    { evidenceId: "E2", result: "pass", measured: "0.31%" },
  ],
};
function seat(s: State, agentId: string, track = "t") {
  act(s, {
    op: "register_reviewer",
    reviewer: { agentId, track, provider: "codex", commit: "abc", noteLength: 0 },
  });
}
function verdict(s: State, data: unknown, meta: Record<string, unknown> = {}) {
  // Each verdict comes from a freshly dispatched reviewer, as in real use.
  const who = (meta.callerAgentId as string | undefined) ?? "judge";
  if (who === "judge" && s.contracts.some((c) => c.track === "t" && c.locked)) seat(s, who);
  apply(s, actionSchema.parse({ op: "submit_verdict", data }), cfg, {
    callerAgentId: "judge",
    callerProvider: "codex",
    workerProviders: ["gemini"],
    ...meta,
  });
  return s.verdicts.at(-1)!;
}

test("a contract binds only after the user locks it, and needs evidence a no-op fails", () => {
  const s = contracted();
  assert.equal(s.contracts[0].locked, null);
  assert.throws(() => act(s, register), /草稿/);
  act(s, {
    op: "edit_contract",
    track: "t",
    fields: { ...fields, evidence: [{ text: "跑通即可" }] },
  });
  assert.match(lockBlockers(s.contracts[0].draft).join(), /什么都不改/);
  assert.throws(() => act(s, { op: "lock_contract", track: "t" }), /无法锁定/);
  act(s, { op: "edit_contract", track: "t", fields });
  act(s, { op: "lock_contract", track: "t" });
  assert.equal(s.contracts[0].revision, 1);
  assert.equal(s.contracts[0].draft, null);
  act(s, register);
  // A Chief draft after locking leaves the binding text untouched.
  apply(
    s,
    actionSchema.parse({ op: "draft_contract", data: { track: "t", ...fields, goal: "能跑就行" } }),
    cfg,
  );
  assert.equal(s.contracts[0].locked!.goal, fields.goal);
  assert.match(instructions(s, "a"), /让排序更贴近真实热度/);
  assert.doesNotMatch(instructions(s, "a"), /能跑就行/);
});

test("requireContract blocks dispatch on tracks with no contract; default stays open", () => {
  const s = chief();
  act(s, register);
  const strict = chief();
  assert.throws(
    () =>
      apply(strict, actionSchema.parse(register), configSchema.parse({ requireContract: true })),
    /意图契约/,
  );
});

test("the overall verdict is computed from evidence, not from the reviewer's wording", () => {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  assert.equal(verdict(s, passing).overall, "PASS");
  // Missing do-nothing baseline on evidence that a no-op must fail.
  const noBaseline = verdict(s, {
    ...passing,
    summary: "全绿",
    criteria: [
      { evidenceId: "E1", result: "pass", measured: "481" },
      { evidenceId: "E2", result: "pass", measured: "0.31%" },
    ],
  });
  assert.equal(noBaseline.overall, "INCOMPLETE");
  assert.match(noBaseline.reasons.join(), /空对照/);
  // An evidence item the reviewer skipped is never silently passed.
  assert.equal(
    verdict(s, { ...passing, criteria: [passing.criteria[0]] }).overall,
    "INCOMPLETE",
  );
  const failed = verdict(s, {
    ...passing,
    summary: "23/24 全绿，形式 BLOCK",
    criteria: [
      { evidenceId: "E1", result: "fail", measured: "462", baseline: "461" },
      passing.criteria[1],
    ],
  });
  assert.equal(failed.overall, "FAIL");
  assert.equal(failed.attempt, 4);
  assert.equal(verdict(s, { ...passing, redLinesBroken: ["放宽了安全阈值"] }).overall, "FAIL");
});

test("only an independent reviewer can submit a verdict", () => {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  act(s, register);
  assert.throws(() => verdict(s, passing, { callerAgentId: "a" }), /大管家不能/);
  assert.throws(() => verdict(s, passing, { callerAgentId: "worker" }), /自己的产出/);
  // Sharing a model family with the Worker is refused only when the user asked for that rule.
  seat(s, "judge");
  assert.throws(
    () =>
      apply(
        s,
        actionSchema.parse({ op: "submit_verdict", data: passing }),
        { ...cfg, reviewerProviderMustDiffer: true },
        { callerAgentId: "judge", callerProvider: "gemini", workerProviders: ["gemini"] },
      ),
    /同一模型来源/,
  );
  assert.throws(() => verdict(s, { ...passing, track: "none" }), /没有已锁定/);
  // A session nobody dispatched cannot judge, and a dispatched one judges once.
  assert.throws(() => verdict(s, passing, { callerAgentId: "passerby" }), /只有总控台派出/);
  seat(s, "once");
  // By default the same model family as the Worker is accepted.
  assert.equal(verdict(s, passing, { callerAgentId: "once", callerProvider: "gemini" }).overall, "PASS");
  assert.throws(() => verdict(s, passing, { callerAgentId: "once" }), /已提交过/);
  assert.equal(s.verdicts.length, 1);
  assert.match(instructions(s, "passerby"), /总控台/);
  seat(s, "fresh");
  assert.match(instructions(s, "fresh"), /独立审查者[\s\S]*让排序更贴近真实热度/);
});

test("five failed verdicts in a row halt dispatch until the user reviews; relock is flagged post-fail", () => {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  const fail = {
    ...passing,
    criteria: [{ evidenceId: "E1", result: "fail", measured: "460", baseline: "461" }],
  };
  for (let i = 0; i < 4; i++) verdict(s, fail);
  assert.equal(s.contracts[0].halted, false);
  verdict(s, fail);
  assert.equal(s.contracts[0].halted, true);
  assert.throws(() => act(s, register), /连续 5 次未通过/);
  assert.match(instructions(s, "a"), /派单暂停/);
  // Moving the goalposts after failing is allowed only for the user, and stays visible.
  act(s, { op: "edit_contract", track: "t", fields: { ...fields, goal: "放宽后的目标" } });
  act(s, { op: "lock_contract", track: "t", reason: "复盘后调整" });
  const c = s.contracts[0];
  assert.equal(c.revision, 2);
  assert.equal(c.postFailRevision, true);
  assert.equal(c.halted, false);
  assert.equal(c.history[0].afterFail, true);
  act(s, register);
  assert.equal(verdict(s, passing).postFailRevision, true);
});

test("findings block only when tied to a contract clause with a reachable path", () => {
  assert.equal(isBlockingFinding("boundary", ""), false);
  assert.equal(isBlockingFinding("boundary", "普通用户粘贴超长文本"), true);
  assert.equal(isBlockingFinding("redline", ""), true);
  assert.equal(isBlockingFinding("none", "任何人"), false);
  assert.equal(isBlockingFinding(undefined, "x"), false);
  const f = (threatens?: string, reach = "") => ({
    id: "f",
    severity: "warning" as const,
    category: "general",
    title: "t",
    detail: "",
    suggestion: "",
    status: "open" as const,
    threatens: threatens as never,
    reach,
  });
  // No contract: reports behave exactly as before.
  assert.equal(classifyReport(false, "WARNING", [f()]).verdict, "WARNING");
  const downgraded = classifyReport(true, "CRITICAL", [f(), f("boundary")]);
  assert.equal(downgraded.verdict, "WATCH");
  assert.equal(downgraded.rawVerdict, "CRITICAL");
  assert.equal(classifyReport(true, "WARNING", [f("goal", "线上全部流量")]).verdict, "WARNING");
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  const v = verdict(s, {
    ...passing,
    findings: [
      { title: "超长输入未截断", threatens: "none" },
      { title: "线上人群与离线网格不一致", threatens: "claim", reach: "所有线上请求" },
    ],
  });
  assert.equal(v.overall, "FAIL");
  assert.deepEqual(v.findings.map((x) => x.blocking), [false, true]);
});

test("closing a worker requires its work to be committed", () => {
  const s = chief();
  act(s, register);
  const close = (extra: object, meta: object) =>
    apply(
      s,
      actionSchema.parse({
        op: "close_worker",
        data: { workerId: s.workers[0].workerId, summary: "done", ...extra },
      }),
      cfg,
      meta,
    );
  assert.throws(() => close({}, { worktreeDirty: 5, worktreeHead: "abc" }), /未提交/);
  assert.throws(() => close({ leaveUncommitted: true }, { worktreeDirty: 5 }), /reason/);
  close({ leaveUncommitted: true, reason: "仅临时日志" }, { worktreeDirty: 5, worktreeHead: "abc" });
  assert.equal(s.workers[0].status, "closed");
  assert.equal(s.workers[0].uncommittedAtClose, 5);
  assert.equal(s.workers[0].deliveredCommit, "abc");
});

test("repo hygiene: local main follows the remote unless local work is in the way", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ct-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sh = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      stdio: "pipe",
    })
      .toString()
      .trim();
  const origin = join(dir, "origin.git"),
    up = join(dir, "up"),
    local = join(dir, "local");
  sh(dir, "init", "--bare", "-b", "main", origin);
  sh(dir, "clone", origin, up);
  writeFileSync(join(up, "a.txt"), "1");
  sh(up, "add", ".");
  sh(up, "commit", "-m", "one");
  sh(up, "push", "origin", "HEAD:main");
  sh(dir, "clone", origin, local);
  const advance = (n: string) => {
    writeFileSync(join(up, "a.txt"), n);
    sh(up, "commit", "-am", n);
    sh(up, "push", "origin", "HEAD:main");
  };
  advance("2");
  // A local edit to a file the update touches: git refuses, nothing is changed, the reason is reported.
  writeFileSync(join(local, "a.txt"), "local edit");
  let r = (await inspectRepo(local, { fetch: true, autoSync: true }))!;
  assert.deepEqual([r.behind, r.dirty, r.branch, r.defaultBranch], [1, 1, "main", "origin/main"]);
  assert.match(r.syncBlocked, /本地改动挡住了更新/);
  assert.equal(readFileSync(join(local, "a.txt"), "utf8"), "local edit");
  sh(local, "checkout", "--", "a.txt");
  // Unrelated untracked files (reports, scratch notes) no longer hold the sync back, and survive it.
  writeFileSync(join(local, "wip.txt"), "wip");
  assert.equal(canFastForward(r), true);
  r = (await inspectRepo(local, { fetch: true, autoSync: true }))!;
  assert.deepEqual([r.behind, r.dirty, r.syncBlocked], [0, 1, ""]);
  assert.match(r.lastSyncResult, /已快进 1/);
  assert.equal(sh(local, "rev-parse", "HEAD"), sh(up, "rev-parse", "HEAD"));
  assert.equal(readFileSync(join(local, "wip.txt"), "utf8"), "wip");
  rmSync(join(local, "wip.txt"));
  // Main checkout parked on another branch: local main still moves, the working tree does not.
  advance("2b");
  sh(local, "checkout", "-q", "-b", "parked");
  const parkedHead = sh(local, "rev-parse", "HEAD");
  r = (await inspectRepo(local, { fetch: true, autoSync: true }))!;
  assert.equal(sh(local, "rev-parse", "main"), sh(up, "rev-parse", "HEAD"));
  assert.equal(sh(local, "rev-parse", "HEAD"), parkedHead);
  assert.match(r.lastSyncResult, /已把本地 main 快进 1 个提交/);
  assert.equal(r.syncBlocked, "");
  sh(local, "checkout", "-q", "main");
  sh(local, "branch", "-D", "parked");
  // Auto sync off, or local commits ahead: left alone.
  advance("3");
  r = (await inspectRepo(local, { fetch: true, autoSync: false }))!;
  assert.equal(r.behind, 1);
  writeFileSync(join(local, "b.txt"), "b");
  sh(local, "add", ".");
  sh(local, "commit", "-m", "local");
  r = (await inspectRepo(local, { fetch: true, autoSync: true }))!;
  assert.deepEqual([r.behind, r.ahead], [1, 1]);
  assert.match(r.syncBlocked, /1 个未推送的提交/);
  // Worker worktree: uncommitted work is visible; the main checkout is not judged.
  const wt = join(dir, "wt");
  sh(local, "worktree", "add", "-b", "feat", wt, "origin/main");
  assert.equal(await worktreeDelivery(local, local), null);
  assert.equal((await worktreeDelivery(local, wt))!.dirty, 0);
  writeFileSync(join(wt, "new.txt"), "x");
  assert.equal((await worktreeDelivery(local, wt))!.dirty, 1);
  assert.equal(await inspectRepo(join(dir, "missing"), { fetch: false, autoSync: true }), null);
  assert.equal(remoteBaseRef("main", "origin/main"), "origin/main");
  assert.equal(remoteBaseRef("refs/heads/main", "origin/main"), "refs/heads/main");
  assert.equal(remoteBaseRef("feat/x", "origin/main"), "feat/x");
  assert.equal(remoteBaseRef("main", ""), "main");
});

test("server: contract ops are user-only, verdicts reach the user verbatim, worktrees branch from origin", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const home = mkdtempSync(join(tmpdir(), "ct-gov-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const notes: { title: string; body?: string }[] = [];
  const stop = contribute({
    // This run opts into the different-model rule, which is off by default.
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { ...cfg, reviewerProviderMustDiffer: true } }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
    notifications: {
      send: async (n: { title: string; body?: string }) => {
        notes.push(n);
        return { status: "sent", notificationId: "n" };
      },
    },
  } as unknown as PluginServerContext);
  t.after(stop);
  const sent: { to: string; text: string }[] = [],
    cards: { to: string; item: { kind: string; data: { overall: string } } }[] = [];
  const created: { agentId: string; provider: string; modeId?: string }[] = [];
  let rejectReceipt = false;
  const providers: Record<string, string> = { chief: "gemini", worker: "gemini", judge: "codex", twin: "gemini" };
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { provider: providers[id] ?? "test", model: "m" } }),
          workspaceId: "w",
          send: async (text: string, options?: { activeTurnBehavior: string }) => {
            if (text.includes("Worker 收工")) {
              assert.equal(options?.activeTurnBehavior, "queue");
              if (rejectReceipt) throw Error("simulated temporary outage");
            }
            sent.push({ to: id, text });
          },
          timeline: {
            append: async (item: never) => {
              cards.push({ to: id, item });
              return { seq: 1, epoch: "e" };
            },
          },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ workspaceDirectory: home }),
          agents: {
            create: async ({ agentId, config }: { agentId: string; config: { provider: string; modeId?: string } }) => {
              created.push({ agentId, provider: config.provider, modeId: config.modeId });
              return {
                id: agentId,
                send: async (text: string) => {
                  sent.push({ to: agentId, text });
                },
              };
            },
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!({ workspaceId: "w", action: actionSchema.parse(action) }, ctx);
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const open = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w", agentId: "chief", purpose: "interactive", tools: [] } },
    ctx,
  );
  const names = open.tools.map((x: { name: string }) => x.name);
  for (const op of ["lock_contract", "edit_contract", "resume_contract", "delete_contract"])
    assert.equal(names.includes("ct_" + op), false);
  for (const op of ["manage_alert", "register_reviewer"])
    assert.equal(names.includes("ct_" + op), false);
  const invoke = (name: string, agentId: string, data: unknown) =>
    open.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId: "w" } });
  await assert.rejects(invoke("ct_draft_contract", "worker", { track: "t", ...fields }), /大管家/);
  // Drafting hands the Chief the full text to paste; only the user's /lock makes it binding.
  // Everyday work needs no contract, and the Chief cannot start one on its own initiative.
  await assert.rejects(
    invoke("ct_draft_contract", "chief", { track: "t", ...fields }),
    /契约流程只由用户发起[\s\S]*\/contract/,
  );
  assert.doesNotMatch(open.appendSystemPrompt.join(" "), /用户已用 \/contract 发起/);
  await rpc({ op: "start_contract", requirement: "把排序改成按真实热度" });
  assert.match(sent.at(-1)!.text, /用户要求这件事走契约流程[\s\S]*把排序改成按真实热度[\s\S]*锁定前不要派单/);
  assert.equal(sent.at(-1)!.to, "chief");
  const drafted = await invoke("ct_draft_contract", "chief", { track: "t", ...fields });
  assert.match(drafted.text, /原样贴给用户[\s\S]*契约草稿 · t[\s\S]*让排序更贴近真实热度[\s\S]*E1：[\s\S]*\/lock/);
  await assert.rejects(invoke("ct_register_worker", "chief", register.data), /草稿/);
  await rpc({ op: "lock_contract", track: "t" });
  await assert.rejects(rpc({ op: "lock_contract", track: "t" }), /没有待生效的草稿/);
  assert.match(sent.at(-1)!.text, /用户已锁定/);
  // On a contracted track the plugin creates the Worker and writes its brief; nobody registers one by hand.
  await assert.rejects(invoke("ct_register_worker", "chief", register.data), /ct_dispatch_worker/);
  await assert.rejects(invoke("ct_register_worker", "worker", register.data), /ct_dispatch_worker/);
  const order = { track: "t", goal: "重做排序", workspaceId: "w", provider: "gemini/pro", leases: ["DB/Orders"] };
  await assert.rejects(invoke("ct_dispatch_worker", "worker", order), /大管家/);
  await assert.rejects(invoke("ct_dispatch_worker", "chief", { ...order, track: "nope" }), /没有生效中的契约/);
  await assert.rejects(invoke("ct_dispatch_worker", "chief", { ...order, note: "x".repeat(2001) }));
  const dispatched = await invoke("ct_dispatch_worker", "chief", { ...order, note: "从 ranking/ 目录看起" });
  assert.match(dispatched.text, /任务书由总控台按契约生成/);
  const workerId = created[0].agentId;
  providers[workerId] = "gemini";
  const workerBriefText = sent.find((m) => m.to === workerId)!.text;
  assert.match(workerBriefText, /重做排序[\s\S]*让排序更贴近真实热度[\s\S]*不得放宽安全阈值[\s\S]*从 ranking\/ 目录看起/);
  // The acceptance measures are the reviewer's business and are not handed to the Worker.
  assert.doesNotMatch(workerBriefText, /top-30 的 3h 增长/);
  // Nor can it look them up: the ledger it is shown leaves them out, the Chief's does not.
  const asWorker = await invoke("ct_get_status", workerId, {});
  assert.doesNotMatch(asWorker.text + JSON.stringify(asWorker.structuredContent), /top-30 的 3h 增长/);
  assert.match(asWorker.text, /让排序更贴近真实热度/);
  const asChief = await invoke("ct_get_status", "chief", {});
  assert.match(asChief.text, /top-30 的 3h 增长/);
  let board = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.deepEqual(
    board.workers.map((w) => [w.agentId, w.briefed, w.status]),
    [[workerId, true, "active"]],
  );
  created.length = 0;
  await assert.rejects(invoke("ct_submit_verdict", "chief", passing), /大管家不能/);
  await assert.rejects(invoke("ct_submit_verdict", "judge", passing), /只有总控台派出/);
  const review = { track: "t", commit: "abc123", note: "看 experiments/ 目录" };
  await assert.rejects(invoke("ct_request_review", "worker", { ...review, provider: "codex" }), /大管家/);
  await assert.rejects(invoke("ct_request_review", "chief", review), /未指定审查者模型/);
  await assert.rejects(
    invoke("ct_request_review", "chief", { ...review, provider: "gemini/pro" }),
    /同一模型来源/,
  );
  await assert.rejects(
    invoke("ct_request_review", "chief", { ...review, provider: "codex", note: "x".repeat(2001) }),
  );
  await invoke("ct_request_review", "chief", { ...review, provider: "codex/gpt" });
  // The user can start a review from the panel without going through the Chief.
  await rpc({ op: "request_review", data: { track: "t", commit: "def456", provider: "claude" } });
  assert.equal(created.length, 2);
  const pendingSeats = (await rpc({ op: "get_status", data: {} })).state.reviewers;
  assert.deepEqual(pendingSeats.map((r: { verdictId: string | null }) => r.verdictId), [null, null]);
  const judge = created[0].agentId;
  // Reviewers run without permission prompts, in each provider's own mode.
  assert.deepEqual(created.map((x) => x.modeId), ["full-access", "bypassPermissions"]);
  // The brief is the contract plus the commit; the Chief's words are fenced off as a pointer.
  const briefText = sent.find((m) => m.to === judge)!.text;
  assert.match(briefText, /abc123[\s\S]*让排序更贴近真实热度[\s\S]*目标本身达成了吗[\s\S]*仅作为去哪里看的线索/);
  await invoke("ct_submit_verdict", judge, {
    ...passing,
    summary: "整体很成功",
    criteria: [{ evidenceId: "E1", result: "fail", measured: "462", baseline: "461" }],
  });
  assert.deepEqual([cards[0].to, cards[0].item.kind, cards[0].item.data.overall], ["chief", "verdict", "FAIL"]);
  assert.match(sent.at(-1)!.text, /判决原文[\s\S]*FAIL[\s\S]*E1 未达成/);
  assert.match(notes[0].title, /FAIL/);
  // The fix goes back to the Worker who wrote it, with the reviewer's findings in the reviewer's
  // words: the Chief does not get to retell the verdict or prescribe the repair.
  board = (await rpc({ op: "get_status", data: {} })).state as State;
  await rpc({ op: "close_worker", data: { workerId: board.workers[0].workerId, summary: "done" } });
  const madeBeforeFix = created.length;
  const fix = await invoke("ct_dispatch_worker", "chief", { ...order, goal: "修复验收发现", note: "可能和缓存有关" });
  assert.equal(created.length, madeBeforeFix);
  assert.match(fix.text, /交回原 Worker[\s\S]*不要再另发消息向它转述判决/);
  assert.equal(sent.at(-1)!.to, workerId);
  assert.match(
    sent.at(-1)!.text,
    /没有通过独立验收[\s\S]*原话，未经转述[\s\S]*E1 未达成[\s\S]*实测：462[\s\S]*最低范围，不是全部[\s\S]*不是让验收通过[\s\S]*未经验证，可以质疑或不采纳）：可能和缓存有关/,
  );
  board = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.deepEqual(
    board.workers.map((w) => [w.agentId, w.status]),
    [[workerId, "closed"], [workerId, "active"]],
  );
  // The fix goes back to the reviewer who failed it: no new session, only what did not pass.
  await assert.rejects(
    invoke("ct_request_review", "chief", { track: "t", commit: "abc123" }),
    /就是上次未通过的那一个/,
  );
  const before = created.length;
  const again = await invoke("ct_request_review", "chief", { track: "t", commit: "fix789" });
  assert.equal(created.length, before);
  assert.match(again.text, /交回原审查者做第 2 轮复验/);
  assert.equal(sent.at(-1)!.to, judge);
  assert.match(sent.at(-1)!.text, /第 2 轮复验[\s\S]*fix789[\s\S]*git diff abc123\.\.fix789[\s\S]*E1 未达成/);
  await invoke("ct_submit_verdict", judge, {
    track: "t",
    summary: "修复有效",
    criteria: [
      { evidenceId: "E1", result: "pass", measured: "481", baseline: "461" },
      { evidenceId: "E2", result: "pass", measured: "0.31%" },
    ],
  });
  board = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.deepEqual(
    [board.verdicts.at(-1)!.overall, board.verdicts.at(-1)!.round, board.verdicts.at(-1)!.subject.commit],
    ["PASS", 2, "fix789"],
  );
  assert.match(sent.at(-1)!.text, /原审查者第 2 轮复验[\s\S]*PASS/);
  const base = hooks.get("worktree.create.before")!;
  // Not a git repo: the request is left as the caller made it.
  assert.equal(
    await base({ request: { kind: "branch-off", repoRoot: home, baseRef: "main" } }),
    undefined,
  );
  assert.equal(await base({ request: { kind: "checkout-branch", repoRoot: home } }), undefined);

  // ---- Patrol memory, insights and sentinels ----
  const names2 = open.tools.map((x: { name: string }) => x.name);
  for (const op of ["manage_sentinel", "record_sentinel", "open_advisor", "prompt_handoff"])
    assert.equal(names2.includes("ct_" + op), false);
  for (const op of ["decide_insight", "propose_sentinel"])
    assert.equal(names2.includes("ct_" + op), true);
  const finding = {
    title: "缓存命中率下降",
    detail: "从 92% 降到 61%",
    suggestion: "检查失效策略",
    threatens: "redline",
  };
  const insight = {
    headline: "成功证据测的是点击量，但目标说的是留存",
    observed: "两条证据都只统计首日点击，没有任何一条看 7 日后是否回访",
    implication: "排序可能在优化标题党，证据全绿也不代表目标达成",
    suggestion: "下一版契约加一条 7 日回访率的证据",
    confidence: "signs",
  };
  const cardsBefore = cards.length,
    notesBefore = notes.length;
  await assert.rejects(
    invoke("ct_submit_report", "patrol", {
      verdict: "WATCH",
      summary: "s",
      insights: [{ ...insight, headline: "提交 3f9a2b7c1d4e5f60 之后变慢" }],
    }),
    /说人话/,
  );
  await assert.rejects(
    invoke("ct_submit_report", "patrol", {
      verdict: "WATCH",
      summary: "s",
      insights: [insight, { ...insight, headline: "二" }, { ...insight, headline: "三" }],
    }),
  );
  await invoke("ct_submit_report", "patrol", {
    verdict: "CRITICAL",
    summary: "缓存出问题了",
    findings: [finding],
    insights: [insight],
  });
  // The insight goes to the user, as a card in the patrol's own conversation; the Chief only hears the finding.
  const insightCard = cards.slice(cardsBefore) as unknown as { to: string; item: { kind: string } }[];
  assert.deepEqual(insightCard.map((x) => [x.to, x.item.kind]), [["patrol", "insight"]]);
  assert.match(notes.slice(notesBefore).map((n) => n.title).join("|"), /💡 成功证据测的是点击量/);
  const toChief = () => sent.filter((m) => m.to === "chief").map((m) => m.text);
  assert.match(toChief().at(-1)!, /缓存命中率下降/);
  assert.equal(toChief().some((x) => /留存/.test(x)), false);
  // Saying the same thing again adds nothing.
  await invoke("ct_submit_report", "patrol2", { verdict: "HEALTHY", summary: "ok", insights: [insight] });
  let st = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.equal(st.insights.length, 1);
  // The next patrol starts with no memory of its own, and is told what the ledger knows.
  const patrolOpen = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "patrol3",
        purpose: "interactive",
        tools: [],
        labels: { "paseo.schedule-id": "manual-audit", "paseo.schedule-run": "run-3" },
      },
    },
    ctx,
  );
  const patrolPrompt = patrolOpen.appendSystemPrompt.join("\n");
  assert.match(patrolPrompt, /仍未解决的问题[\s\S]*缓存命中率下降（已出现 1 次）/);
  assert.match(patrolPrompt, /已经提过的洞见[\s\S]*成功证据测的是点击量/);
  assert.match(patrolPrompt, /这是背景，不是检查范围/);
  // It may close what it verified, with evidence, and only by a title the ledger knows.
  await assert.rejects(
    invoke("ct_submit_report", "patrol3", {
      verdict: "HEALTHY",
      summary: "ok",
      resolved: [{ title: "从没报过的问题", evidence: "跑了一遍没复现" }],
    }),
    /不在已知问题清单/,
  );
  await assert.rejects(
    invoke("ct_submit_report", "patrol3", {
      verdict: "HEALTHY",
      summary: "ok",
      resolved: [{ title: "缓存命中率下降", evidence: "好了" }],
    }),
  );
  await invoke("ct_submit_report", "patrol3", {
    verdict: "HEALTHY",
    summary: "ok",
    resolved: [{ title: "缓存命中率下降", evidence: "连续 3 次采样命中率 91%–93%" }],
  });
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  const ledger = Object.values(st.schedules.find((x) => x.scheduleId === "manual-audit")!.seen!);
  assert.deepEqual(ledger.map((e) => [e.title, e.status]), [["缓存命中率下降", "closed"]]);
  // Back again after being closed: raised as news, not as a quiet repeat.
  await invoke("ct_submit_report", "patrol4", { verdict: "CRITICAL", summary: "又来了", findings: [finding] });
  assert.match(toChief().at(-1)!, /曾关闭后复发/);
  // The user decides what an insight becomes; adopting hands it to the Chief in plain words.
  const insightId = st.insights[0].insightId;
  await rpc({ op: "decide_insight", insightId, decision: "adopt" });
  assert.match(toChief().at(-1)!, /用户采纳了一条巡检洞见[\s\S]*如果属实[\s\S]*ct_draft_contract/);
  await rpc({ op: "decide_insight", insightId, decision: "dismiss" });
  const afterDismiss = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "patrol5",
        purpose: "interactive",
        tools: [],
        labels: { "paseo.schedule-id": "manual-audit" },
      },
    },
    ctx,
  );
  assert.match(afterDismiss.appendSystemPrompt.join("\n"), /用户认为没用的洞见[\s\S]*成功证据测的是点击量/);

  // Sentinels: a command, an exit code, no model.
  const sentinel = { name: "备份新鲜度", command: "echo backup is 30h old; exit 3", everyMinutes: 60 };
  await rpc({ op: "manage_sentinel", data: { action: "upsert", sentinel } });
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  const sid = st.sentinels[0].sentinelId;
  st = (await rpc({ op: "manage_sentinel", data: { action: "run", sentinelId: sid } })).state as State;
  assert.equal(st.sentinels[0].lastOk, false);
  assert.match(st.sentinels[0].lastOutput, /backup is 30h old/);
  assert.doesNotMatch(st.sentinels[0].lastOutput, /Command failed:/);
  assert.match(notes.at(-1)!.title, /哨兵未通过 · 备份新鲜度/);
  assert.equal(notes.at(-1)!.body, "backup is 30h old");
  assert.match(toChief().at(-1)!, /🔴 哨兵「备份新鲜度」未通过/);
  // Still failing: no second notification.
  const quiet = [notes.length, toChief().length];
  st = (await rpc({ op: "manage_sentinel", data: { action: "run", sentinelId: sid } })).state as State;
  assert.deepEqual([notes.length, toChief().length], quiet);
  await rpc({
    op: "manage_sentinel",
    data: { action: "upsert", sentinel: { ...sentinel, sentinelId: sid, command: "true" } },
  });
  st = (await rpc({ op: "manage_sentinel", data: { action: "run", sentinelId: sid } })).state as State;
  assert.equal(st.sentinels[0].lastOk, true);
  // A warning-level sentinel tells the Chief and the panel, and leaves the user alone.
  await rpc({
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: { sentinelId: "soft", name: "磁盘余量", command: "exit 1", severity: "warning" },
    },
  });
  const beforeSoft = notes.length;
  st = (await rpc({ op: "manage_sentinel", data: { action: "run", sentinelId: "soft" } })).state as State;
  assert.equal(notes.length, beforeSoft);
  assert.equal(st.sentinels.find((x) => x.sentinelId === "soft")!.severity, "warning");
  assert.match(toChief().at(-1)!, /🟡 哨兵「磁盘余量」未通过（警告级/);
  await rpc({
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: { sentinelId: "soft", name: "磁盘余量", command: "exit 1", severity: "critical" },
    },
  });
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.equal(st.sentinels.find((x) => x.sentinelId === "soft")!.severity, "critical");
  await rpc({ op: "manage_sentinel", data: { action: "delete", sentinelId: "soft" } });
  // A close gate keeps the lease open until the worker's own directory passes.
  const active = st.workers.find((w) => w.status === "active")!;
  const activeDir = isAbsolute(active.worktree) ? active.worktree : join(home, active.worktree);
  mkdirSync(activeDir, { recursive: true });
  await rpc({
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: { name: "测试必须通过", command: "test -f passed.txt", when: "worker_close" },
    },
  });
  const close = { workerId: active.workerId, summary: "done",
    delivered: [{ evidenceId: "D1", where: "report.md" }] };
  const beforeClose = toChief().length;
  await assert.rejects(invoke("ct_close_worker", active.agentId, close), /收工检查「测试必须通过」未通过/);
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.equal(st.workers.find((w) => w.workerId === active.workerId)!.status, "active");
  assert.equal(toChief().length, beforeClose);
  writeFileSync(join(activeDir, "passed.txt"), "ok");
  await Promise.all([1, 2].map(() => invoke("ct_close_worker", active.agentId, close)));
  assert.equal(toChief().length, beforeClose + 1);
  const receipt = toChief().at(-1)!;
  assert.ok(receipt.includes(active.workerId) && receipt.includes(active.agentId));
  assert.match(receipt, /Worker 收工[\s\S]*report.md[\s\S]*done/);
  await invoke("ct_close_worker", active.agentId, close);
  assert.equal(toChief().length, beforeClose + 1);
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.equal(st.workers.find((w) => w.workerId === active.workerId)!.status, "closed");
  // A failed queue operation must not roll back the lease release or lose the result.
  await invoke("ct_register_worker", "worker", {
    ...register.data, agentId: "worker", track: "retry", worktree: activeDir,
  });
  const retryId = ((await rpc({ op: "get_status", data: {} })).state as State).workers.at(-1)!.workerId;
  const stopData = { workerId: retryId, outcome: "blocked", reason: "missing input", summary: "paused" };
  rejectReceipt = true;
  await invoke("ct_close_worker", "worker", stopData);
  const lastWorker = async () => ((await rpc({ op: "get_status", data: {} })).state as State).workers.at(-1)!;
  assert.equal((await lastWorker()).status, "closed");
  assert.equal((await lastWorker()).closeNoticePending, true);
  rejectReceipt = false;
  t.mock.timers.tick(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(toChief().at(-1)!, /blocked[\s\S]*missing input/);
  assert.equal((await lastWorker()).closeNoticePending, undefined);
  assert.equal(toChief().length, beforeClose + 2);
});

test("a Chief tombstone is only a proposal unless a FAIL verdict or the user backs it", () => {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  const add = (data: object, caller?: string) =>
    apply(
      s,
      actionSchema.parse({
        op: "add_decision",
        data: { verdict: "路线不可行", evidence: "e", ban: "禁止再试", ...data },
      }),
      cfg,
      caller ? { callerAgentId: caller } : undefined,
    );
  add({ ban: "猜测" }, "a");
  assert.equal(s.decisions[0].status, "proposed");
  // A proposal is not shown to agents as a ban.
  assert.doesNotMatch(JSON.stringify(brief(s)), /猜测/);
  const pass = verdict(s, passing);
  assert.throws(() => add({ ban: "x", verdictId: pass.verdictId }, "a"), /FAIL/);
  const fail = verdict(s, {
    ...passing,
    criteria: [{ evidenceId: "E1", result: "fail", measured: "1", baseline: "2" }],
  });
  add({ ban: "有判决依据", verdictId: fail.verdictId }, "a");
  assert.equal(s.decisions[1].status, "active");
  assert.equal(s.decisions[1].basis, "verdict:" + fail.verdictId);
  // The Chief cannot lift a ban that a verdict or the user established.
  assert.throws(
    () =>
      apply(
        s,
        actionSchema.parse({
          op: "supersede_decision",
          data: { decisionId: s.decisions[1].decisionId },
        }),
        cfg,
        { callerAgentId: "a" },
      ),
    /只能由用户/,
  );
  add({ ban: "用户写的" });
  assert.equal(s.decisions[2].basis, "user");
  act(s, { op: "confirm_decision", decisionId: s.decisions[0].decisionId });
  assert.deepEqual([s.decisions[0].status, s.decisions[0].basis], ["active", "user"]);
  add({ ban: "又一个猜测" }, "a");
  act(s, { op: "reject_decision", decisionId: s.decisions[3].decisionId });
  assert.equal(s.decisions.length, 3);
});

test("repeated patrol findings are recognised by the plugin, whatever the reporter calls them", () => {
  assert.equal(
    fingerprint({ category: "ops", title: "safety-shadow 穿透 12 条（本轮新增）" }),
    fingerprint({ category: "ops", title: "Safety-Shadow 穿透 37 条(本轮新增)" }),
  );
  const f = [{ category: "ops", title: "safety-shadow 穿透 12 条" }];
  let r = dedupeFindings(undefined, f, "run1", "t1");
  assert.equal(r.findings[0].repeat, 0);
  assert.equal(worthWaking(r.findings), true);
  // Same run seen twice (tool report, then parsed output) is not a repeat.
  assert.equal(dedupeFindings(r.seen, f, "run1", "t1").findings[0].repeat, 0);
  r = dedupeFindings(r.seen, f, "run2", "t2");
  assert.equal(r.findings[0].repeat, 1);
  assert.equal(worthWaking(r.findings), false);
  r = dedupeFindings(r.seen, f, "run3", "t3");
  r = dedupeFindings(r.seen, f, "run4", "t4");
  // Persisting for a fourth run escalates once, then goes quiet again.
  assert.equal(r.findings[0].repeat, 3);
  assert.equal(worthWaking(r.findings), true);
  assert.equal(worthWaking(dedupeFindings(r.seen, f, "run5", "t5").findings), false);
  assert.equal(
    worthWaking(dedupeFindings(r.seen, [...f, { category: "ops", title: "磁盘将满" }], "run5", "t5").findings),
    true,
  );
  // End to end through the model: the second report of the same thing is stamped.
  const s = chief();
  const report = () =>
    apply(
      s,
      actionSchema.parse({
        op: "submit_report",
        data: { scheduleId: "p", verdict: "WARNING", summary: "s", findings: [{ title: "队列积压 40 条" }] },
      }),
      cfg,
      { callerAgentId: "patrol" },
    );
  report();
  report();
  assert.equal(s.schedules[0].lastReport!.findings[0].repeat, 1);
  assert.match(
    formatScheduleAlert({
      name: "p",
      verdict: "WARNING",
      summary: "",
      findings: s.schedules[0].lastReport!.findings,
      reportPath: null,
      error: null,
    }),
    /已连续第 2 轮/,
  );
});

test("an acceptance PASS archives the contract out of every prompt; a new revision reopens it", () => {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  assert.match(instructions(s, "a"), /让排序更贴近真实热度/);
  assert.equal(verdict(s, passing).overall, "PASS");
  assert.notEqual(s.contracts[0].archivedAtUtc, null);
  assert.doesNotMatch(instructions(s, "a"), /让排序更贴近真实热度/);
  const status = compactStatus(s, "a", null);
  if (!("archivedContractsCount" in status)) throw Error("expected the compact form");
  assert.equal(status.contracts.length, 0);
  assert.equal(status.archivedContractsCount, 1);
  assert.equal(status.latestVerdicts.length, 0);
  assert.doesNotMatch(brief(s), /让排序更贴近真实热度/);
  assert.match(brief(s), /"archivedTracks": \[\s*"t"/);
  // Without requireContract a finished track does not block follow-up work; with it, a new revision is needed.
  act(s, register);
  assert.throws(
    () =>
      apply(
        contractedArchived(),
        actionSchema.parse(register),
        configSchema.parse({ requireContract: true }),
      ),
    /已验收归档/,
  );
  // The user can bring it back, or a newly locked revision does.
  act(s, { op: "unarchive_contract", track: "t" });
  assert.match(instructions(s, "a"), /让排序更贴近真实热度/);
  act(s, { op: "archive_contract", track: "t" });
  act(s, { op: "edit_contract", track: "t", fields: { ...fields, goal: "第二版目标" } });
  act(s, { op: "lock_contract", track: "t" });
  assert.equal(s.contracts[0].archivedAtUtc, null);
  assert.match(instructions(s, "a"), /第二版目标/);
  // Turning the setting off keeps passed contracts in play.
  const keep = contracted();
  act(keep, { op: "lock_contract", track: "t" });
  seat(keep, "judge");
  apply(keep, actionSchema.parse({ op: "submit_verdict", data: passing }), configSchema.parse({ archiveOnPass: false }), {
    callerAgentId: "judge",
    callerProvider: "codex",
    workerProviders: ["gemini"],
  });
  assert.equal(keep.contracts[0].archivedAtUtc, null);
});
function contractedArchived() {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  verdict(s, passing);
  return s;
}

test("closed workers beyond the retention limit are dropped; active ones never are", () => {
  const s = chief();
  for (let i = 0; i < MAX_CLOSED + 5; i++) {
    act(s, {
      op: "register_worker",
      data: { ...register.data, agentId: "w" + i, worktree: "tree/" + i, leases: ["L" + i] },
    });
    if (i > 0)
      act(s, { op: "close_worker", data: { workerId: s.workers.at(-1)!.workerId, summary: "done" } });
  }
  assert.equal(s.workers.filter((w) => w.status === "closed").length, MAX_CLOSED);
  assert.equal(s.workers.filter((w) => w.status === "active").length, 1);
  assert.equal(s.workers[0].agentId, "w0");
});

test("a reviewer gets its own detached checkout of the commit, with the range to read", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ct-review-repo-")),
    out = mkdtempSync(join(tmpdir(), "ct-review-out-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "base\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD");
  g("update-ref", "refs/remotes/origin/main", base);
  g("checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "a.txt"), "delivered\n");
  g("commit", "-q", "-am", "work");
  const sha = g("rev-parse", "HEAD");
  // Uncommitted work in the author's directory is not part of what gets reviewed.
  writeFileSync(join(repo, "a.txt"), "still editing\n");

  assert.equal(await reviewCheckout(mkdtempSync(join(tmpdir(), "ct-nogit-")), sha, join(out, "x")), null);
  await assert.rejects(reviewCheckout(repo, "deadbeef", join(out, "y")), /找不到提交/);
  await assert.rejects(reviewCheckout(repo, "--help", join(out, "y")), /找不到提交/);

  const dir = join(out, "reviews", "r1");
  const k = (await reviewCheckout(repo, "feature", dir))!;
  assert.equal(k.sha, sha);
  assert.equal(k.base, base);
  assert.equal(k.defaultBranch, "origin/main");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "delivered\n");
  // Detached: nothing the reviewer does there moves a branch.
  assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: dir, encoding: "utf8" }).trim(), "");
  writeFileSync(join(dir, "a.txt"), "reviewer scribble\n");
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "still editing\n");

  const text = reviewBrief(contractedArchived().contracts[0], {
    commit: "feature",
    checkout: k,
  });
  assert.ok(text.includes(`git diff ${base}..${sha}`));
  assert.ok(text.includes(dir));
  assert.match(text, /干净检出/);

  await removeReviewCheckout(repo, dir);
  assert.equal(existsSync(dir), false);
  assert.doesNotMatch(g("worktree", "list"), /r1/);
});

test("everyday work is the default: no contract, no review; a contract starts only with the user", () => {
  const s = chief();
  const prompt = instructions(s, "a");
  assert.match(prompt, /日常需求默认直接办/);
  assert.match(prompt, /契约流程只由用户发起/);
  // Dispatch works straight away, and the delivery is marked as not independently checked.
  act(s, register);
  const w = s.workers[0];
  apply(
    s,
    actionSchema.parse({ op: "close_worker", data: { workerId: w.workerId, summary: "done" } }),
    cfg,
    { changedFiles: 2, changedLines: 30, worktreeHead: "abc" },
  );
  assert.deepEqual([w.unreviewed, w.changedFiles, w.changedLines], [true, 2, 30]);
  const draft = (track: string) =>
    apply(s, actionSchema.parse({ op: "draft_contract", data: { track, ...fields } }), cfg, {
      callerAgentId: "a",
    });
  assert.throws(() => draft("t"), /契约流程只由用户发起/);
  // The user may always write one by hand in the panel.
  act(s, { op: "edit_contract", track: "manual", fields });
  act(s, { op: "discard_draft", track: "manual" });
  // /contract opens the door; the Chief may split the need into several tracks until one is locked.
  act(s, { op: "start_contract", requirement: "重做排序" });
  assert.match(instructions(s, "a"), /用户已用 \/contract 发起契约流程，需求原文：重做排序/);
  draft("t");
  draft("t2");
  act(s, { op: "lock_contract", track: "t" });
  assert.notEqual(s.contractRequest, null);
  act(s, { op: "lock_contract", track: "t2" });
  assert.equal(s.contractRequest, null);
  assert.throws(() => draft("t3"), /契约流程只由用户发起/);
  // Revising a contract that exists stays the Chief's job.
  draft("t");
  // Work on a track with a locked contract is reviewed work.
  act(s, { op: "register_worker", data: { ...register.data, agentId: "w2", worktree: "tree/B", leases: ["L2"] } });
  const w2 = s.workers.at(-1)!;
  act(s, { op: "close_worker", data: { workerId: w2.workerId, summary: "done" } });
  assert.equal(w2.unreviewed, false);
});

test("changeSize measures a delivery against where its branch left the default branch", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ct-size-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const g = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "1\n2\n3\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  g("update-ref", "refs/remotes/origin/main", g("rev-parse", "HEAD"));
  assert.deepEqual(await changeSize(repo, g("rev-parse", "HEAD")), { files: 0, lines: 0 });
  g("checkout", "-q", "-b", "feat");
  writeFileSync(join(repo, "a.txt"), "1\nchanged\n3\n");
  writeFileSync(join(repo, "b.txt"), "new\n");
  g("add", ".");
  g("commit", "-q", "-m", "work");
  assert.deepEqual(await changeSize(repo, g("rev-parse", "HEAD")), { files: 2, lines: 3 });
  assert.equal(await changeSize(join(repo, "missing"), "x"), null);
});

test("reviewer mode: blank or 'unattended' means no prompts, 'default' leaves it to the provider", () => {
  assert.equal(reviewerMode("", "codex/gpt-x"), "full-access");
  assert.equal(reviewerMode(" Unattended ", "codex/gpt-x"), "full-access");
  assert.equal(reviewerMode("unattended", "claude/opus"), "bypassPermissions");
  assert.equal(reviewerMode("default", "codex"), undefined);
  assert.equal(reviewerMode("auto", "codex"), "auto");
});

test("a Worker is shown what to build, not how it will be measured", () => {
  const s = chief();
  act(s, { op: "start_contract", requirement: "把空出的三个月用起来" });
  const data = {
    track: "r",
    goal: "把空出的三个月纳入训练",
    boundary: "线上评分服务",
    evidence: [
      { id: "D1", text: "置信区间写入 metrics_summary.json", kind: "deliverable" },
      { id: "M1", text: "全量区分度不低于 0.885", noopFails: true },
    ],
    redLines: ["90 天隔离不能动"],
  };
  apply(s, actionSchema.parse({ op: "draft_contract", data }), cfg, { callerAgentId: "a" });
  const c = s.contracts[0];
  // Unmarked evidence is a measure: nothing reaches the Worker by default.
  assert.deepEqual(c.draft!.evidence.map((e) => e.kind), ["deliverable", "measure"]);
  act(s, { op: "lock_contract", track: "r" });
  const forWorker = workerContractText(c);
  assert.match(forWorker, /把空出的三个月纳入训练[\s\S]*90 天隔离不能动[\s\S]*D1：置信区间写入/);
  assert.doesNotMatch(forWorker, /0\.885/);
  assert.match(forWorker, /不需要自证达标/);
  assert.match(workerBrief(c, { goal: "扩充训练集" }), /delivered 里逐条写明[\s\S]*D1/);
  // The Chief and the reviewer still see everything, with each item labelled.
  assert.match(contractText(c), /D1［产出要求］[\s\S]*M1［验收度量］：全量区分度不低于 0\.885/);
  // A briefed Worker's system prompt carries the short version too.
  act(s, { op: "register_worker", data: { ...register.data, agentId: "w1", track: "r" } });
  const w = s.workers[0];
  w.briefed = true;
  assert.doesNotMatch(instructions(s, "w1"), /0\.885/);
  assert.match(instructions(s, "w1"), /D1：置信区间写入/);
  // It cannot close while a deliverable is unaccounted for: this is what catches a dropped output.
  const close = (extra: object) =>
    act(s, { op: "close_worker", data: { workerId: w.workerId, summary: "done", ...extra } });
  assert.throws(() => close({}), /还不能收工[\s\S]*D1/);
  assert.throws(() => close({ delivered: [{ evidenceId: "M1", where: "x" }] }), /D1/);
  close({ delivered: [{ evidenceId: "D1", where: "metrics_summary.json 的 ci95 字段" }] });
  assert.equal(w.status, "closed");
  assert.equal(w.delivered![0].evidenceId, "D1");
  // Contracts written before the split keep handing everything to the Worker.
  const legacy = contractSchema.parse({
    track: "old",
    revision: 1,
    locked: { goal: "g", boundary: "b", evidence: [{ id: "E1", text: "旧证据" }] },
  });
  assert.match(workerContractText(legacy), /E1：旧证据/);
});

test("a re-check by the same reviewer carries over what passed and re-judges what did not", () => {
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  const first = verdict(s, {
    ...passing,
    commit: "aaa",
    criteria: [
      { evidenceId: "E1", result: "pass", measured: "481", baseline: "461" },
      { evidenceId: "E2", result: "fail", measured: "回退到 0.9%" },
    ],
  });
  assert.equal(first.overall, "FAIL");
  assert.throws(
    () => apply(s, actionSchema.parse({ op: "submit_verdict", data: passing }), cfg, { callerAgentId: "judge" }),
    /总控台会通知你复验/,
  );
  const text = recheckBrief(s.contracts[0], first, { sha: "bbb", round: 2, checkout: true });
  assert.match(text, /git checkout --detach bbb[\s\S]*git diff aaa\.\.bbb[\s\S]*E2 未达成[\s\S]*上次已通过的证据（E1）[\s\S]*不要重跑/);
  act(s, {
    op: "register_reviewer",
    reviewer: {
      agentId: "judge",
      track: "t",
      kind: "acceptance",
      provider: "codex",
      commit: "bbb",
      noteLength: 0,
      previousVerdictId: first.verdictId,
      round: 2,
    },
  });
  // Only the failed item is re-judged; E1 is left out and carried over.
  apply(
    s,
    actionSchema.parse({
      op: "submit_verdict",
      data: { track: "t", summary: "已修复", criteria: [{ evidenceId: "E2", result: "pass", measured: "0.30%" }] },
    }),
    cfg,
    { callerAgentId: "judge", callerProvider: "codex", workerProviders: ["gemini"] },
  );
  const second = s.verdicts.at(-1)!;
  assert.deepEqual(
    [second.overall, second.round, second.subject.commit, second.criteria.map((c) => Boolean(c.carried))],
    ["PASS", 2, "bbb", [true, false]],
  );
  assert.equal(second.criteria[0].measured, "481");
  // What failed last time is never carried: leaving it out is "not tested".
  act(s, { op: "unarchive_contract", track: "t" });
  const s2 = contracted();
  act(s2, { op: "lock_contract", track: "t" });
  const f2 = verdict(s2, { ...passing, criteria: [{ evidenceId: "E1", result: "fail", measured: "1", baseline: "2" }] });
  act(s2, {
    op: "register_reviewer",
    reviewer: { agentId: "judge", track: "t", kind: "acceptance", provider: "codex", commit: "c", noteLength: 0, previousVerdictId: f2.verdictId, round: 2 },
  });
  apply(s2, actionSchema.parse({ op: "submit_verdict", data: { track: "t", summary: "x", criteria: [] } }), cfg, {
    callerAgentId: "judge",
    callerProvider: "codex",
    workerProviders: ["gemini"],
  });
  assert.equal(s2.verdicts.at(-1)!.overall, "INCOMPLETE");
});

test("a review checkout is filed as a workspace of the project, not as a stray project", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-rws-")),
    repo = mkdtempSync(join(tmpdir(), "ct-rws-repo-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const g = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "1\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  const sha = g("rev-parse", "HEAD");

  const handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values: cfg }) }),
    addHook: () => {},
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
    notifications: { send: async () => ({}) },
  } as unknown as PluginServerContext);
  t.after(stop);
  const made: { source: { kind: string; path: string; projectId?: string }; title?: string }[] = [];
  const agents: { via: string; agentId: string }[] = [];
  const archived: string[] = [];
  let failCreate = false;
  const agentHandle = (agentId: string) => ({ id: agentId, send: async () => {} });
  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { provider: "gemini" } }),
          workspaceId: "w",
          send: async () => {},
        }),
        create: async ({ agentId }: { agentId: string }) => {
          agents.push({ via: "bare", agentId });
          return agentHandle(agentId);
        },
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ projectId: "p1", projectRootPath: repo }),
          agents: {
            create: async ({ agentId }: { agentId: string }) => {
              agents.push({ via: "chief-workspace", agentId });
              return agentHandle(agentId);
            },
          },
        }),
        create: async (o: (typeof made)[number]) => {
          if (failCreate) throw Error("host too old");
          made.push(o);
          return {
            id: "wks_review" + made.length,
            agents: {
              create: async ({ agentId }: { agentId: string }) => {
                agents.push({ via: "wks_review" + made.length, agentId });
                return agentHandle(agentId);
              },
            },
          };
        },
        archive: async (id: string) => {
          archived.push(id);
          return {};
        },
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({ op: "edit_contract", track: "t", fields });
  await rpc({ op: "lock_contract", track: "t" });
  const out = await rpc({ op: "request_review", data: { track: "t", commit: sha, provider: "codex" } });
  const seat = (out.state as State).reviewers[0];
  // One workspace, in this project, on the plugin's own checkout of the commit.
  assert.equal(made.length, 1);
  assert.deepEqual(
    [made[0].source.kind, made[0].source.projectId, made[0].source.path, made[0].title],
    ["directory", "p1", seat.worktree, "验收 · t · 第 1 版"],
  );
  assert.ok(seat.worktree!.includes("paseo-control-tower-reviews"));
  assert.equal(readFileSync(join(seat.worktree!, "a.txt"), "utf8"), "1\n");
  assert.deepEqual(agents, [{ via: "wks_review1", agentId: seat.agentId }]);
  assert.equal(seat.workspaceId, "wks_review1");
  // A host that cannot file it under the project still gets its review, the old way.
  failCreate = true;
  writeFileSync(join(repo, "a.txt"), "2\n");
  g("commit", "-q", "-am", "next");
  await rpc({ op: "delete_contract", track: "t" });
  await rpc({ op: "edit_contract", track: "u", fields });
  await rpc({ op: "lock_contract", track: "u" });
  await rpc({ op: "request_review", data: { track: "u", commit: "HEAD", provider: "codex" } });
  assert.equal(agents.at(-1)!.via, "bare");
  assert.deepEqual(archived, []);
});

test("after a second failure the fix brief asks for the common root before any change", () => {
  const s = empty("w");
  const data = {
    goal: "把空出的三个月纳入训练",
    boundary: "只动训练脚本",
    evidence: [
      { id: "D1", text: "置信区间写入 metrics_summary.json", kind: "deliverable" },
      { id: "M1", text: "全量区分度不低于 0.885", noopFails: true },
      { id: "M2", text: "不引用未来数据" },
    ],
    redLines: ["90 天隔离不能动"],
  };
  act(s, { op: "edit_contract", track: "r", fields: data });
  act(s, { op: "lock_contract", track: "r" });
  const c = s.contracts[0];
  const verdict = (attempt: number, failed: string, measured: string) =>
    verdictSchema.parse({
      verdictId: "v" + attempt,
      track: "r",
      revision: 1,
      attempt,
      kind: "acceptance",
      reviewerAgentId: "j",
      reviewerProvider: "codex",
      subject: { commit: "c" + attempt },
      criteria: ["M1", "M2"].map((id) => ({
        evidenceId: id,
        text: c.locked!.evidence.find((e) => e.id === id)!.text,
        result: id === failed ? "fail" : "pass",
        measured: id === failed ? measured : "ok",
      })),
      overall: "FAIL",
      reasons: [failed + " 未达成"],
      summary: "截断未来行情后结果变了",
      submittedAtUtc: "2026-12-14T00:00:00Z",
    });
  const first = fixBrief(c, [verdict(1, "M1", "0.871")], { goal: "修复", sameWorker: true });
  // Only what failed is shown; the measures that passed stay with the reviewer.
  assert.match(first, /M1 未达成：全量区分度不低于 0\.885｜实测：0\.871[\s\S]*截断未来行情后结果变了/);
  assert.doesNotMatch(first, /M2|先不要动手改|把空出的三个月/);
  const second = fixBrief(c, [verdict(1, "M1", "0.871"), verdict(2, "M2", "差 14.55bp")], {
    goal: "修复",
    sameWorker: false,
  });
  // A fresh Worker gets the contract; after two failures it is told to look for the pattern first.
  assert.match(
    second,
    /把空出的三个月[\s\S]*M2 未达成[\s\S]*连续 2 次没有通过[\s\S]*第 1 次：M1[\s\S]*第 2 次：M2[\s\S]*先不要动手改[\s\S]*D1/,
  );
});

test("a Worker can stop honestly: blocked, partial or disproved, with the reason on the ledger", () => {
  const s = chief();
  act(s, {
    op: "edit_contract",
    track: "r",
    fields: {
      goal: "验证调仓效应是否存在",
      boundary: "只写 data/derived/wip，不改动受版本管理的文件",
      evidence: [
        { id: "D1", text: "研究报告写入 audits/", kind: "deliverable" },
        { id: "M1", text: "截断未来数据后结论不变", noopFails: true },
      ],
      redLines: [],
    },
  });
  act(s, { op: "lock_contract", track: "r" });
  act(s, { op: "register_worker", data: { ...register.data, agentId: "w1", track: "r" } });
  const w = s.workers[0];
  w.briefed = true;
  const close = (extra: object) =>
    apply(
      s,
      actionSchema.parse({ op: "close_worker", data: { workerId: w.workerId, summary: "跑完了三期样本", ...extra } }),
      cfg,
      { worktreeDirty: 2 },
    );
  // The brief no longer tells a research Worker to commit against its own boundary.
  assert.match(workerBrief(s.contracts[0], { goal: "研究" }), /不允许改动受版本管理的文件[\s\S]*不需要提交[\s\S]*invalidated/);
  assert.throws(() => close({}), /outcome=blocked \/ partial \/ invalidated/);
  assert.throws(() => close({ outcome: "invalidated" }), /写明原因/);
  close({ outcome: "invalidated", reason: "截断未来数据后超额收益消失，效应不成立" });
  assert.deepEqual([w.status, w.outcome], ["closed", "invalidated"]);
  assert.match(w.summary, /【前提被推翻】截断未来数据后超额收益消失[\s\S]*跑完了三期样本/);
  // What the Worker may be shown of the ledger: deliverables only, failures kept.
  const view = workerView(s);
  assert.deepEqual(view.contracts[0].locked!.evidence.map((e) => e.id), ["D1"]);
});

test("auto-lock makes the Chief's draft binding at once, except after a failed verdict", () => {
  const s = chief();
  const draft = (extra: object = {}) =>
    apply(
      s,
      actionSchema.parse({ op: "draft_contract", data: { track: "t", ...fields, ...extra } }),
      cfg,
      { callerAgentId: s.chief!.agentId },
    );
  // The switch is the user's, and it does not let the Chief start a contract on its own.
  assert.ok((userOnlyOps as readonly string[]).includes("set_auto_lock"));
  act(s, { op: "set_auto_lock", on: true });
  assert.throws(() => draft(), /契约流程只由用户发起/);
  act(s, { op: "start_contract", requirement: "把排序改成按真实热度" });
  draft();
  const c = s.contracts[0];
  assert.deepEqual([Boolean(c.locked), c.draft, c.revision, c.autoLocked], [true, null, 1, true]);
  // In autoLock mode, contractRequest stays open throughout the Chief's drafting turn even when
  // Chief interleaves drafting and dispatching parallel split contracts, then closes on the next turn.
  act(s, {
    op: "register_worker",
    data: { agentId: "w-auto", track: "t", goal: "落地", worktree: "wt/t", leases: ["src/t.ts"] },
  });
  draft({ track: "t-split" });
  assert.equal(s.contracts.length, 2);
  act(s, {
    op: "register_worker",
    data: { agentId: "w-split", track: "t-split", goal: "并行落地", worktree: "wt/t-split", leases: ["src/split.ts"] },
  });
  s.chief!.turns += 1;
  assert.throws(() => draft({ track: "t-late" }), /契约流程只由用户发起/);
  assert.equal(s.contractRequest, null);
  assert.match(instructions(s, s.chief!.agentId), /已开启自动锁定[\s\S]*验收未通过之后的修订仍需用户亲自/);
  // A revision before any failure also takes effect; the old version stays in the history.
  draft({ goal: "让排序更贴近真实热度（含长尾）" });
  assert.deepEqual([c.revision, c.history.length, c.autoLocked], [2, 1, true]);
  // After a failed verdict the goalposts move only when the user says so.
  c.failStreak = 1;
  draft({ goal: "放宽一点" });
  assert.deepEqual([c.revision, c.draft?.goal], [2, "放宽一点"]);
  act(s, { op: "lock_contract", track: "t" });
  assert.deepEqual([c.revision, c.autoLocked, c.postFailRevision], [3, false, true]);
});

test("the reviewer model comes from the contract, then the caller, then the default; a clash never needs the settings", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-rm-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        // The default reviewer is the same family as the Worker, and the two must differ.
        values: { ...cfg, reviewerProviderMustDiffer: true, reviewerProvider: "gemini/pro" },
      }),
    }),
    addHook: () => {},
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
    notifications: { send: async () => ({}) },
  } as unknown as PluginServerContext);
  t.after(stop);
  const created: { agentId: string; provider: string }[] = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { provider: created.find((x) => x.agentId === id)?.provider ?? "gemini" },
          }),
          workspaceId: "w",
          send: async () => {},
          timeline: { append: async () => ({ seq: 1, epoch: "e" }) },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ workspaceDirectory: home }),
          agents: {
            create: async ({ agentId, config }: { agentId: string; config: { provider: string } }) => {
              created.push({ agentId, provider: config.provider });
              return { id: agentId, send: async () => {} };
            },
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!({ workspaceId: "w", action: actionSchema.parse(action) }, ctx);
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const open = async (track: string, reviewer?: string) => {
    await rpc({ op: "edit_contract", track, fields: { ...fields, reviewer } });
    await rpc({ op: "lock_contract", track });
    await rpc({
      op: "dispatch_worker",
      data: { track, goal: "做", workspaceId: "w", provider: "gemini/pro", leases: ["L/" + track] },
    });
    const board = (await rpc({ op: "get_status", data: {} })).state as State;
    await rpc({
      op: "close_worker",
      data: { workerId: board.workers.at(-1)!.workerId, summary: "done" },
    });
  };
  const review = (track: string, provider?: string) =>
    rpc({ op: "request_review", data: { track, commit: "abc123", provider } });
  await open("a");
  // Nothing but the clashing default: the caller is told to name another model, not to edit settings.
  await assert.rejects(review("a"), /同一模型来源[\s\S]*gemini\/pro[\s\S]*不需要用户改设置/);
  await review("a", "codex/gpt");
  assert.equal(created.at(-1)!.provider, "codex/gpt");
  // The contract's own choice wins over both the caller and the default.
  await open("b", "claude/opus");
  await review("b", "codex/gpt");
  assert.equal(created.at(-1)!.provider, "claude/opus");
  // A contract that names the Worker's own family falls through to the next choice that differs.
  await open("c", "gemini/flash");
  await review("c", "codex/gpt");
  assert.equal(created.at(-1)!.provider, "codex/gpt");
});

test("archived contracts do not leak into patrols; job schedules skip read-only injection and contract downgrade", async (t) => {
  // 1. Pure state checks: schedule kind, archived contract isolation, auto-ack, run-failure recovery.
  const s = contracted();
  act(s, { op: "lock_contract", track: "t" });
  s.schedules.push(
    scheduleRecordSchema.parse({
      scheduleId: "patrol-1",
      name: "live-ops",
      cron: "0 10 * * *",
    }),
    scheduleRecordSchema.parse({
      scheduleId: "job-1",
      name: "red-verdict-12h",
      kind: "job",
      cron: "0 10 * * *",
    }),
  );
  // While contract t is live: patrol sees it; job does NOT get read-only override or contract scope.
  const patrolWhileLive = instructions(s, "p1", { scheduleId: "patrol-1" });
  assert.match(patrolWhileLive, /只读，不要修复任何东西/);
  assert.match(patrolWhileLive, /让排序更贴近真实热度/);
  const jobWhileLive = instructions(s, "j1", { scheduleId: "job-1" });
  assert.match(jobWhileLive, /定时流水线任务 Agent/);
  assert.doesNotMatch(jobWhileLive, /只读，不要修复任何东西/);
  assert.doesNotMatch(jobWhileLive, /让排序更贴近真实热度/);

  // Job report is never downgraded by live contracts when reporting milestones without threatens/reach.
  act(s, {
    op: "submit_report",
    data: {
      scheduleId: "job-1",
      verdict: "WARNING",
      summary: "新项目通关",
      findings: [{ title: "需人工核验实盘前置门槛", severity: "warning" }],
      notifyChief: true,
    },
  });
  assert.equal(s.schedules.find((x) => x.scheduleId === "job-1")!.lastReport!.verdict, "WARNING");

  // Kind persists across mergeScheduleRecord and can be toggled via manage_schedule update.
  const mergedJob = mergeScheduleRecord(
    { id: "job-1", name: "red-verdict-12h", status: "active" },
    s.schedules.find((x) => x.scheduleId === "job-1"),
    "/repo",
  );
  assert.equal(mergedJob.kind, "job");
  act(s, {
    op: "manage_schedule",
    data: { action: "update", scheduleId: "patrol-1", kind: "job" },
  });
  assert.equal(s.schedules.find((x) => x.scheduleId === "patrol-1")!.kind, "job");
  act(s, {
    op: "manage_schedule",
    data: { action: "update", scheduleId: "patrol-1", kind: "patrol" },
  });
  assert.equal(s.schedules.find((x) => x.scheduleId === "patrol-1")!.kind, "patrol");

  // Once contract t passes and is archived: patrol prompt no longer contains it, and patrol WARNING stays WARNING.
  assert.equal(verdict(s, passing).overall, "PASS");
  assert.notEqual(s.contracts[0].archivedAtUtc, null);
  const patrolAfterArchive = instructions(s, "p2", { scheduleId: "patrol-1" });
  assert.doesNotMatch(patrolAfterArchive, /让排序更贴近真实热度/);
  act(s, {
    op: "submit_report",
    data: {
      scheduleId: "patrol-1",
      verdict: "WARNING",
      summary: "线上返回 500",
      findings: [{ id: "f-http", title: "首页返回 500", severity: "critical" }],
      notifyChief: true,
    },
  });
  const patrolSched = s.schedules.find((x) => x.scheduleId === "patrol-1")!;
  assert.equal(patrolSched.lastReport!.verdict, "WARNING");
  assert.equal(patrolSched.lastReport!.acked, false);

  // Resolving the last open finding auto-acks the report; reopening un-acks it.
  act(s, {
    op: "manage_schedule",
    data: { action: "set_finding_status", scheduleId: "patrol-1", findingId: "f-http", status: "resolved" },
  });
  assert.equal(patrolSched.lastReport!.acked, true);
  act(s, {
    op: "manage_schedule",
    data: { action: "set_finding_status", scheduleId: "patrol-1", findingId: "f-http", status: "open" },
  });
  assert.equal(patrolSched.lastReport!.acked, false);
  // Another patrol closing it via `resolved` also auto-acks the source schedule.
  act(s, {
    op: "submit_report",
    data: {
      scheduleId: "patrol-2",
      verdict: "HEALTHY",
      summary: "复测已恢复",
      resolved: [{ title: "首页返回 500", evidence: "连续 3 次 curl 返回 HTTP 200" }],
    },
  });
  assert.equal(patrolSched.lastReport!.acked, true);

  // Run-failure recovery closes the run-failed seen entry so a later failure wakes as reopened.
  const failed = mergeScheduleRecord(
    {
      id: "job-1",
      name: "red-verdict-12h",
      status: "active",
      runs: [{ id: "r1", status: "failed", error: "Authentication required" }],
    },
    undefined,
    "/repo",
  );
  const firstFail = dedupeFindings(undefined, failed.lastReport!.findings, "r1", "2026-12-13T01:15:00Z");
  const afterSuccess = resolveRunFailure(firstFail.seen, "2026-12-15T01:24:00Z");
  const nextFail = dedupeFindings(afterSuccess, failed.lastReport!.findings, "r2", "2026-12-16T01:15:00Z");
  assert.equal(nextFail.findings[0].reopened, true);
  assert.equal(worthWaking(nextFail.findings), true);

  // filterSchedulesForRoot isolates schedules per project root without extra CLI calls.
  const filtered = filterSchedulesForRoot(
    [
      { id: "a", target: { config: { cwd: "/home/pc/projects/app-factory" } } },
      { id: "b", target: { config: { cwd: "/home/pc/projects/app-factory/apps/web" } } },
      { id: "c", target: { config: { cwd: "/home/pc/projects/meme-quant" } } },
    ],
    "/home/pc/projects/app-factory/",
  );
  assert.deepEqual(filtered.map((x) => x.id), ["a", "b"]);

  // 2. End-to-end server routing: archived contract does NOT swallow notifyChief=true on patrol WARNING.
  const home = mkdtempSync(join(tmpdir(), "ct-sched-live-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  const handlers = new Map<string, Function>();
  const hooks = new Map<string, Function>();
  const sent: { to: string; text: string }[] = [];
  const pushed: { title: string; body: string; key: string }[] = [];
  const stop = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values: cfg }) }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
    notifications: {
      send: async (n: { title: string; body: string; key: string }) => {
        pushed.push(n);
        return {};
      },
    },
  } as unknown as PluginServerContext);
  t.after(stop);
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { provider: id === "judge" ? "codex" : "gemini" } }),
          workspaceId: "w",
          send: async (text: string) => {
            sent.push({ to: id, text });
          },
          timeline: { append: async () => ({ seq: 1, epoch: "e" }) },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ workspaceDirectory: home }),
          agents: {
            create: async ({ agentId }: { agentId: string }) => ({
              id: agentId,
              send: async () => {},
            }),
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!({ workspaceId: "w", action: actionSchema.parse(action) }, ctx);
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({ op: "edit_contract", track: "t", fields });
  await rpc({ op: "lock_contract", track: "t" });
  await rpc({
    op: "register_reviewer",
    reviewer: { agentId: "judge", track: "t", kind: "acceptance", provider: "codex", commit: "c1", noteLength: 0 },
  });
  const openRes = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "judge",
        purpose: "interactive",
        tools: [],
      },
    },
    ctx,
  );
  const tool = (name: string) => openRes.tools.find((x: { name: string }) => x.name === name);
  // Pass & archive contract t.
  await tool("ct_submit_verdict").execute(passing, { ...ctx, agent: { id: "judge", workspaceId: "w" } });
  const beforeCount = sent.length;
  // Now patrol submits WARNING without threatens/reach — must NOT be swallowed by archived contract t.
  await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "live-ops-agent",
        purpose: "interactive",
        tools: [],
        labels: { "paseo.schedule-id": "live-ops-1", "paseo.schedule-run": "run-500" },
      },
    },
    ctx,
  );
  await tool("ct_submit_report").execute(
    {
      verdict: "WARNING",
      summary: "线上站点不可访问",
      findings: [{ severity: "critical", category: "ops", title: "kerfcheck.com 返回 502" }],
      notifyChief: true,
    },
    { ...ctx, agent: { id: "live-ops-agent", workspaceId: "w" } },
  );
  const newToChief = sent.slice(beforeCount).filter((m) => m.to === "chief");
  assert.equal(newToChief.length, 1);
  assert.match(newToChief[0].text, /kerfcheck\.com 返回 502/);

  // 3. Direct push notification on FAILED schedule run, even when no Chief is active.
  if (process.platform !== "win32") {
    const binDir = mkdtempSync(join(tmpdir(), "ct-paseo-bin-"));
    const prevPath = process.env.PATH ?? "";
    const detailJson = JSON.stringify({
      id: "sched-auth-fail",
      name: "blue-discovery-12h",
      status: "active",
      target: { type: "new-agent", config: { cwd: home } },
      runs: [
        {
          id: "run-auth-1",
          status: "failed",
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          error: "Authentication required",
        },
      ],
    });
    const stubPath = join(binDir, "paseo");
    writeFileSync(
      stubPath,
      `#!/bin/sh\nif [ "$2" = "ls" ]; then\n  printf '%s' '[{"id":"sched-auth-fail"}]'\nelse\n  printf '%s' '${detailJson.replace(/'/g, "'\\''")}'\nfi\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}:${prevPath}`;
    t.after(() => {
      process.env.PATH = prevPath;
      rmSync(binDir, { recursive: true, force: true });
    });
    await rpc({ op: "off", agentId: "chief" });
    const pushBefore = pushed.length;
    await rpc({ op: "sync_schedules" });
    const failPush = pushed.slice(pushBefore);
    assert.equal(failPush.length, 1);
    assert.match(failPush[0].title, /定时任务运行失败 · blue-discovery-12h/);
    assert.match(failPush[0].body, /Authentication required/);
    // Second sync for the same failed run does not spam duplicate push notifications.
    await rpc({ op: "sync_schedules" });
    assert.equal(pushed.slice(pushBefore).length, 1);
  }
});

test("cross-project decision inbox aggregates priorities, deduplicates sentinel alerts, and drops empty review projects", () => {
  const s1 = chief();
  s1.workspaceId = "project:p1";
  s1.root = "/repo/meme-quant";
  s1.chief!.workspaceId = "wks_mq";
  // Failing critical sentinel + its mirrored sentinel:<id> red alert -> must appear ONCE (as sentinel, not duplicate alert).
  act(s1, {
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: { sentinelId: "s-bak", name: "备份新鲜度", command: "exit 1", severity: "critical" },
    },
  });
  act(s1, { op: "record_sentinel", sentinelId: "s-bak", ok: false, output: "FAIL: stale 12h" });
  // Separate warning sentinel -> appears in attention.
  act(s1, {
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: { sentinelId: "s-warn", name: "磁盘余量观察", command: "exit 1", severity: "warning" },
    },
  });
  act(s1, { op: "record_sentinel", sentinelId: "s-warn", ok: false, output: "WARN: 78%" });
  // Proposed decision tombstone -> approval.
  apply(
    s1,
    actionSchema.parse({
      op: "add_decision",
      data: { verdict: "淘汰方案 X", evidence: "回测全亏", ban: "禁止重启 X" },
    }),
    cfg,
    { callerAgentId: "a" },
  );
  // New insight (in badge) + kept insight (visible in inbox, excluded from red badge).
  act(s1, {
    op: "submit_report",
    data: {
      scheduleId: "p-1",
      verdict: "HEALTHY",
      summary: "ok",
      insights: [
        {
          headline: "只做主板比含创业板更稳",
          observed: "9/9 胜",
          implication: "门槛更低",
          suggestion: "锁定主板规则",
          confidence: "confident",
        },
        {
          headline: "次要观察方向",
          observed: "样本偏少",
          implication: "待后续验证",
          suggestion: "先留着",
          confidence: "guess",
        },
      ],
    },
  });
  act(s1, { op: "decide_insight", insightId: s1.insights[1].insightId, decision: "keep" });

  // Second project: draft contract + repo error.
  const s2 = chief();
  s2.workspaceId = "project:p2";
  s2.root = "/repo/app-factory";
  s2.chief!.workspaceId = "wks_af";
  act(s2, { op: "edit_contract", track: "ux", fields });
  s2.repo = {
    checkedAtUtc: "2026-12-15T00:00:00Z",
    branch: "main",
    defaultBranch: "origin/main",
    behind: 0,
    ahead: 0,
    dirty: 0,
    lastSyncAtUtc: null,
    lastSyncResult: "",
    syncBlocked: "",
    error: "fetch 失败：鉴权错误",
  };

  // Empty orphan state (no chief, no contracts, no sentinels) must be hidden from Hub.
  const ghost = empty("project:ghost");
  ghost.root = "/tmp/orphan";
  assert.equal(isVisibleProject(ghost), false);

  const inbox = buildInbox([s1, s2, ghost]);
  assert.deepEqual(
    inbox.projects.map((p) => p.name),
    ["app-factory", "meme-quant"],
  );
  // Blockers: s1 failing critical sentinel + s2 repo error (no duplicate sentinel red alert!).
  assert.deepEqual(
    inbox.byGroup.blocker.map((x) => `${x.projectName}:${x.kind}`),
    ["app-factory:repo_error", "meme-quant:sentinel"],
  );
  // Approvals: s2 contract draft + s1 proposed decision.
  assert.deepEqual(
    inbox.byGroup.approval.map((x) => `${x.projectName}:${x.kind}`),
    ["app-factory:contract_draft", "meme-quant:decision_proposed"],
  );
  // Insights: both new and kept appear in group, new comes first, only new counts in badge.
  assert.equal(inbox.byGroup.insight.length, 2);
  assert.equal(inbox.newInsightCount, 1);
  // Attention: warning sentinel appears in attention.
  assert.deepEqual(
    inbox.byGroup.attention.map((x) => `${x.projectName}:${x.kind}`),
    ["meme-quant:sentinel"],
  );
  // Badge count = 2 blockers + 2 approvals + 1 new insight + 1 attention = 6 (kept insight excluded).
  assert.equal(inbox.badgeCount, 6);
});

test("full-fidelity verdict bus carries finding details, reach, suggestions and disputed-claim warnings across Chief, Worker and re-check", () => {
  const s = chief();
  act(s, { op: "edit_contract", track: "v3-bench", fields });
  act(s, { op: "lock_contract", track: "v3-bench" });
  act(s, {
    op: "register_reviewer",
    reviewer: {
      agentId: "judge-1",
      track: "v3-bench",
      provider: "claude",
      commit: "00bb2e4",
      noteLength: 0,
    },
  });
  apply(
    s,
    actionSchema.parse({
      op: "submit_verdict",
      data: {
        track: "v3-bench",
        commit: "00bb2e4",
        summary: "脚本逐字节复跑一致，但摘要存在越界断言",
        criteria: [
          { evidenceId: "E1", result: "pass", measured: "481", baseline: "461" },
          { evidenceId: "E2", result: "pass", measured: "0.31%" },
        ],
        findings: [
          {
            title: "TL;DR 声称在尾窗全面击败线上模型，但数据不支持",
            detail: "W1C Δρ 置信区间为 [-0.069, +0.005] 跨零，且非大吧吧内排序 0.0903 远低于线上 0.3433",
            reach: "只读摘要做立项决策的负责人会误判架构优劣",
            suggestion: "在摘要补齐置信区间跨零与非大吧短板限定条件",
            threatens: "claim",
          },
          {
            title: "训练集早期快照未做原始日志抽检",
            detail: "仅校验了 12 月留出窗的 2,441 行",
            suggestion: "补跑 10–11 月抽样核对",
            threatens: "none",
          },
        ],
      },
    }),
    cfg,
    { callerAgentId: "judge-1", callerProvider: "claude" },
  );
  const v = s.verdicts.at(-1)!;
  assert.equal(v.overall, "FAIL");

  // 1. Verdict text shown to user & Chief preserves full detail, reach, suggestion, observations & disputed-claim warning.
  const rendered = verdictText(v);
  assert.match(rendered, /阻断发现明细（claim）：TL;DR 声称在尾窗全面击败线上模型/);
  assert.match(rendered, /详情：W1C Δρ 置信区间为 \[-0\.069, \+0\.005\] 跨零/);
  assert.match(rendered, /影响：只读摘要做立项决策的负责人会误判架构优劣/);
  assert.match(rendered, /建议：在摘要补齐置信区间跨零与非大吧短板限定条件/);
  assert.match(rendered, /另有 1 条观察项[\s\S]*训练集早期快照未做原始日志抽检[\s\S]*详情：仅校验了 12 月留出窗/);
  assert.match(rendered, /报告结论失真警示/);

  // 2. Fix brief handed to the Worker carries the exact refutation detail and suggestion.
  const c = s.contracts[0];
  const fix = fixBrief(c, [v], { goal: "收紧报告断言并补齐对照", sameWorker: true });
  assert.match(fix, /详情：W1C Δρ 置信区间为 \[-0\.069, \+0\.005\] 跨零/);
  assert.match(fix, /建议：在摘要补齐置信区间跨零与非大吧短板限定条件/);
  assert.match(fix, /超出实测数据支撑的断言（threatens=claim）/);

  // 3. Recheck brief handed back to the same reviewer retains its blocking finding detail.
  const recheck = recheckBrief(c, v, { sha: "11cc3f5", round: 2, checkout: true });
  assert.match(recheck, /详情：W1C Δρ 置信区间为 \[-0\.069, \+0\.005\] 跨零/);

  // 4. Compact status preserves claimDisputed and blockingFindings across Chief compactions.
  const status = compactStatus(s, s.chief!.agentId, "w");
  assert.ok("latestVerdicts" in status);
  assert.equal(status.latestVerdicts[0].claimDisputed, true);
  assert.equal(status.latestVerdicts[0].blockingFindings.length, 1);
  assert.match(status.latestVerdicts[0].blockingFindings[0].detail, /0\.0903/);
});

test("study contracts treat rigorous disproof as PASS and empower binding decision tombstones", () => {
  const s = chief();
  act(s, { op: "start_contract", requirement: "检验两阶段级联架构是否优于单阶段基线" });
  apply(
    s,
    actionSchema.parse({
      op: "draft_contract",
      data: {
        track: "two-stage-study",
        kind: "study",
        goal: "在对称早期快照与无偏人工窗上公平检验两阶段级联假设是否成立",
        boundary: "仅限离线实验分支，零修改线上代码",
        evidence: [
          { id: "D1", text: "交付可复跑对比脚本与报告", kind: "deliverable", noopFails: true },
          { id: "M1", text: "快照严格因果零泄露，对照基线齐全且结论停在实测数据范围内", kind: "measure", noopFails: true },
        ],
        redLines: ["严禁时间穿越与修改线上代码"],
      },
    }),
    cfg,
    { callerAgentId: s.chief!.agentId },
  );
  const c = s.contracts[0];
  assert.match(draftText(c), /\*\*类型\*\* 探索证伪/);
  act(s, { op: "lock_contract", track: "two-stage-study" });
  assert.equal(c.locked!.kind, "study");
  assert.match(contractText(c), /探索证伪/);
  assert.match(workerBrief(c, { goal: "执行两阶段离线证伪对照" }), /证实或推翻原假设都是满分交付/);
  assert.match(
    reviewBrief(c, { commit: "5c83e2f" }),
    /探索证伪契约[\s\S]*切勿因“候选方案未击败基线”或“原假设被数据证伪”判未达成/,
  );

  // Reviewer verifies the disproof is rigorous and byte-reproducible -> PASS & auto-archive.
  act(s, {
    op: "register_reviewer",
    reviewer: {
      agentId: "judge-study",
      track: "two-stage-study",
      provider: "claude",
      commit: "5c83e2f",
      noteLength: 0,
    },
  });
  apply(
    s,
    actionSchema.parse({
      op: "submit_verdict",
      data: {
        track: "two-stage-study",
        commit: "5c83e2f",
        summary: "复跑一致，证伪成立：无偏窗净阅读显著劣化，不应立项",
        criteria: [
          { evidenceId: "D1", result: "pass", measured: "22 files, 5/5 tests", baseline: "none" },
          { evidenceId: "M1", result: "pass", measured: "99.96% parity, W1A -301.8 [-590,-45]", baseline: "no study" },
        ],
      },
    }),
    cfg,
    { callerAgentId: "judge-study", callerProvider: "claude" },
  );
  const studyPass = s.verdicts.at(-1)!;
  assert.equal(studyPass.overall, "PASS");
  assert.notEqual(c.archivedAtUtc, null);

  // Chief can immediately create an active binding tombstone backed by the study PASS verdict!
  apply(
    s,
    actionSchema.parse({
      op: "add_decision",
      data: {
        decisionId: "no-two-stage-cascade",
        track: "ranking",
        verdict: "全池两阶段级联在无偏窗显著损伤净阅读并放大弱帖，正式证伪不立项",
        evidence: "5c83e2f 独立复跑：W1A 48h Top25% -301.8，弱帖拦截仅 0.52%",
        ban: "禁止推进全池两阶段适发级联架构",
        verdictId: studyPass.verdictId,
      },
    }),
    cfg,
    { callerAgentId: s.chief!.agentId },
  );
  assert.deepEqual(
    [s.decisions[0].status, s.decisions[0].basis],
    ["active", "verdict:" + studyPass.verdictId],
  );

  // By contrast, a normal delivery contract's PASS verdict cannot be used by an agent to ban future work.
  act(s, { op: "edit_contract", track: "ship-it", fields });
  act(s, { op: "lock_contract", track: "ship-it" });
  act(s, {
    op: "register_reviewer",
    reviewer: {
      agentId: "judge-ship",
      track: "ship-it",
      kind: "acceptance",
      provider: "codex",
      commit: "abc",
      noteLength: 0,
    },
  });
  apply(
    s,
    actionSchema.parse({ op: "submit_verdict", data: { ...passing, track: "ship-it" } }),
    cfg,
    { callerAgentId: "judge-ship", callerProvider: "codex" },
  );
  const deliveryPass = s.verdicts.at(-1)!;
  assert.equal(deliveryPass.overall, "PASS");
  assert.throws(
    () =>
      apply(
        s,
        actionSchema.parse({
          op: "add_decision",
          data: {
            verdict: "封禁某路线",
            evidence: "无",
            ban: "禁令",
            verdictId: deliveryPass.verdictId,
          },
        }),
        cfg,
        { callerAgentId: s.chief!.agentId },
      ),
    /FAIL 的判决，或探索证伪契约/,
  );
});

test("shared read-only bases auto-stamp digests, broadcast to Workers and Reviewers, and block overlapping write leases", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-base-")),
    repo = join(home, "repo"),
    prevHome = process.env.PASEO_HOME;
  mkdirSync(join(repo, "evals"), { recursive: true });
  writeFileSync(join(repo, "evals", "harness.py"), "def score_all(): return True\n");
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  const handlers = new Map<string, Function>();
  const hooks = new Map<string, Function>();
  const sent: { to: string; text: string }[] = [];
  const stop = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values: cfg }) }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
    notifications: { send: async () => ({}) },
  } as unknown as PluginServerContext);
  t.after(stop);

  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { provider: id.startsWith("rev") ? "claude" : "gemini", status: "idle" } }),
          workspaceId: "w",
          send: async (text: string) => {
            sent.push({ to: id, text });
          },
          timeline: { append: async () => ({ seq: 1, epoch: "e" }) },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ projectId: "p-base", projectRootPath: repo, workspaceDirectory: repo }),
          agents: {
            create: async ({ agentId }: { agentId: string }) => ({
              id: agentId,
              send: async (text: string) => {
                sent.push({ to: agentId, text });
              },
            }),
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!({ workspaceId: "w", action: actionSchema.parse(action) }, ctx);
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const open = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w", agentId: "chief", purpose: "interactive", tools: [] } },
    ctx,
  );
  const invoke = (name: string, agentId: string, data: unknown) =>
    open.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId: "w" } });

  // Non-Chief cannot register a shared base.
  await assert.rejects(
    invoke("ct_manage_base", "stranger", {
      action: "set",
      baseId: "eval-harness",
      title: "统一评测靶场",
      location: "evals/harness.py",
      usage: "只读调用 score_all()",
    }),
    /大管家/,
  );

  // Chief registers project-local file base -> SHA-256 prefix auto-computed.
  await invoke("ct_manage_base", "chief", {
    action: "set",
    baseId: "eval-harness",
    title: "5 模型同窗评测靶场",
    location: "evals/harness.py",
    usage: "统一调用 score_all() 输出全臂对照表，禁止各分支私自重写评测脚本",
  });

  // User locks a shared raw dataset base from the panel -> Chief cannot overwrite or archive it.
  await rpc({
    op: "manage_base",
    data: {
      action: "set",
      baseId: "due-15m-raw",
      title: "入池 +15m 对称快照底表",
      location: ".work/shared-raw",
      usage: "所有轨道只读加载，严禁重复从 3000 万行原始日志重建",
    },
  });
  await assert.rejects(
    invoke("ct_manage_base", "chief", { action: "archive", baseId: "due-15m-raw" }),
    /用户锁定/,
  );

  const board = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.equal(board.bases.length, 2);
  assert.equal(board.bases[0].digest.length, 16);
  assert.equal(board.bases[0].basis, "chief");
  assert.equal(board.bases[1].basis, "user");

  // Write-lease protection: overlapping write leases on either base are refused; disjoint leases succeed.
  await assert.rejects(
    invoke("ct_register_worker", "w-bad1", {
      agentId: "w-bad1",
      track: "exp-1",
      goal: "误改靶场",
      worktree: repo,
      leases: ["evals/**"],
    }),
    /共享只读基座保护[\s\S]*eval-harness/,
  );
  await assert.rejects(
    invoke("ct_register_worker", "w-bad2", {
      agentId: "w-bad2",
      track: "exp-2",
      goal: "误写底表",
      worktree: repo,
      leases: [".work/shared-raw/due.parquet"],
    }),
    /共享只读基座保护[\s\S]*due-15m-raw/,
  );
  await invoke("ct_register_worker", "w-ok", {
    agentId: "w-ok",
    track: "exp-ok",
    goal: "干净实验",
    worktree: repo,
    leases: ["experiments/v45/**"],
  });
  // Everyday registered Worker's system instructions automatically include the shared bases!
  const workerOpen = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w", agentId: "w-ok", purpose: "interactive", tools: [] } },
    ctx,
  );
  assert.match(
    workerOpen.appendSystemPrompt.join("\n"),
    /项目共享只读基座[\s\S]*eval-harness[\s\S]*due-15m-raw/,
  );
  const activeBefore = ((await rpc({ op: "get_status", data: {} })).state as State).workers.find(
    (w) => w.agentId === "w-ok",
  )!;
  await invoke("ct_close_worker", "w-ok", { workerId: activeBefore.workerId, summary: "done" });

  // Contracted Worker & Reviewer briefs also receive the shared bases automatically.
  await rpc({ op: "edit_contract", track: "c-exp", fields: { ...fields, kind: "study" } });
  await rpc({ op: "lock_contract", track: "c-exp" });
  await invoke("ct_dispatch_worker", "chief", {
    track: "c-exp",
    goal: "跑五方对照",
    workspaceId: "w",
    provider: "gemini/pro",
    leases: ["experiments/c_exp/**"],
  });
  const dispatchedText = sent.at(-1)!.text;
  assert.match(dispatchedText, /项目共享只读基座[\s\S]*eval-harness[\s\S]*校验 [0-9a-f]{16}[\s\S]*due-15m-raw/);

  await invoke("ct_request_review", "chief", {
    track: "c-exp",
    commit: "abc1234",
    provider: "claude/opus",
  });
  const reviewerText = sent.at(-1)!.text;
  assert.match(reviewerText, /项目共享只读基座（审查参照）[\s\S]*eval-harness[\s\S]*due-15m-raw/);

  // Once the user archives due-15m-raw, a dedicated maintenance worker can take a lease on .work/shared-raw.
  const dispatchedWorker = ((await rpc({ op: "get_status", data: {} })).state as State).workers.find(
    (w) => w.status === "active",
  )!;
  await rpc({
    op: "close_worker",
    data: { workerId: dispatchedWorker.workerId, summary: "done", outcome: "partial", reason: "仅用于检验基座下发，先行释放工作区" },
  });
  await rpc({ op: "manage_base", data: { action: "archive", baseId: "due-15m-raw" } });
  await invoke("ct_register_worker", "w-maint", {
    agentId: "w-maint",
    track: "refresh-raw",
    goal: "升级共享底表",
    worktree: repo,
    leases: [".work/shared-raw/**"],
  });
});

test("hand-opened sessions get no tools or role text; Chief-spawned sessions do", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-hand-")),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);
  const reloaded: string[] = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { provider: "test", model: "m", status: "idle" } }),
          workspaceId: "w",
          archivedAt: null,
          send: async () => {},
          reload: async () => {
            reloaded.push(id);
            return null;
          },
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!({ workspaceId: "w", action: actionSchema.parse(action) }, ctx);
  const open = (agentId: string, extra: Record<string, unknown> = {}) =>
    hooks.get("agent.open.before")!(
      { request: { workspaceId: "w", agentId, purpose: "interactive", tools: [], ...extra } },
      ctx,
    );

  // /chief reopens the hand-opened session so it picks up the tools and the Chief role text.
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  assert.deepEqual(reloaded, ["chief"]);
  const chief = await open("chief");
  assert.ok(chief.tools.length > 0);
  assert.match(chief.appendSystemPrompt.join("\n"), /大管家/);

  // A session the user opens by hand, while the Chief is on duty: untouched.
  assert.equal(await open("mine"), undefined);
  // A session the user spawns from their own session: still theirs.
  assert.equal(await open("mine-child", { labels: { "paseo.parent-agent-id": "mine" } }), undefined);

  // A session the Chief spawns: tools and delegated role text, without mutating request.metadata
  // (Paseo's agent.open.before hook only permits env, tools, mcpServers, appendSystemPrompt, wrap).
  const childMeta = {};
  const child = await open("kid", { labels: { "paseo.parent-agent-id": "chief" }, metadata: childMeta });
  assert.ok(child.tools.length > 0);
  assert.match(child.appendSystemPrompt.join("\n"), /大管家派出的会话/);
  assert.equal(child.metadata, childMeta);
  assert.equal(Object.keys(child.metadata).length, 0);
  // Reopened after the Chief stepped down, the tower still remembers it as delegated.
  await rpc({ op: "off", agentId: "chief" });
  assert.deepEqual(reloaded, ["chief", "chief"]);
  assert.ok((await open("kid")).tools.length > 0);
  // The former Chief, reopened by /chief off, is a plain session again.
  assert.equal(await open("chief"), undefined);
});

test("oversized draft hint, delivery anti-overclaim guard, and fresh-worker regression list in fixBrief", () => {
  const s = empty("w");
  const baseFields = {
    goal: "拆分并落地模块 A",
    boundary: "所有用户正常调用",
    redLines: ["不删库"],
    tier: "mid" as const,
  };
  // Normal contract (<= 6 evidence, <= 3 deliverables): no split hint.
  act(s, {
    op: "edit_contract",
    track: "small",
    fields: {
      ...baseFields,
      evidence: [
        { id: "D1", text: "交付模块 A", kind: "deliverable", noopFails: true },
        { id: "M1", text: "单测通过", kind: "measure", noopFails: false },
      ],
    },
  });
  assert.doesNotMatch(draftText(s.contracts[0]), /单契约过大/);

  // Oversized contract (> 3 deliverables): shows split hint.
  act(s, {
    op: "edit_contract",
    track: "big",
    fields: {
      ...baseFields,
      evidence: [
        { id: "D1", text: "模块 1", kind: "deliverable", noopFails: true },
        { id: "D2", text: "模块 2", kind: "deliverable", noopFails: true },
        { id: "D3", text: "模块 3", kind: "deliverable", noopFails: true },
        { id: "D4", text: "模块 4", kind: "deliverable", noopFails: true },
      ],
    },
  });
  assert.match(draftText(s.contracts[1]), /单契约过大[\s\S]*拆分成 2~3 条小契约/);

  // Delivery workerContractText includes anti-overclaim & anti-test-weakening guard.
  act(s, { op: "lock_contract", track: "small" });
  const wText = workerContractText(s.contracts[0]);
  assert.match(wText, /严禁夸大覆盖/);
  assert.match(wText, /严禁通过放宽原有测试断言/);

  // fixBrief surfaces deduplicated prior-round blocking titles only for a fresh worker on 2+ fails.
  const v1 = verdictSchema.parse({
    verdictId: "v1",
    track: "small",
    revision: 1,
    attempt: 1,
    kind: "acceptance",
    reviewerAgentId: "rev1",
    reviewerProvider: "claude/opus",
    subject: { commit: "aaa1111" },
    criteria: [{ evidenceId: "D1", text: "交付模块 A", result: "fail", measured: "缺文件" }],
    findings: [
      { title: "旧边界截断漏洞", threatens: "boundary", reach: "大输入", blocking: true },
      { title: "普通观察项", threatens: "none", reach: "", blocking: false },
    ],
    summary: "第 1 轮未过",
    overall: "FAIL",
    reasons: ["D1 未通过"],
    submittedAtUtc: "2026-12-16T00:00:00Z",
  });
  const v2 = verdictSchema.parse({
    ...v1,
    verdictId: "v2",
    attempt: 2,
    subject: { commit: "bbb2222" },
    findings: [
      { title: "本轮新问题", threatens: "goal", reach: "常规路径", blocking: true },
    ],
  });
  const freshFix = fixBrief(s.contracts[0], [v1, v2], { goal: "修复", sameWorker: false });
  assert.match(freshFix, /前几轮已暴露过的阻断项[\s\S]*旧边界截断漏洞/);
  assert.doesNotMatch(freshFix, /普通观察项/);
  const sameFix = fixBrief(s.contracts[0], [v1, v2], { goal: "修复", sameWorker: true });
  assert.doesNotMatch(sameFix, /前几轮已暴露过的阻断项/);
});

test("shouldAutoReview and shouldAutoFix enforce loop safety valves", () => {
  const s = empty("w");
  act(s, {
    op: "edit_contract",
    track: "t1",
    fields: {
      goal: "实现功能",
      boundary: "正常使用",
      evidence: [{ id: "D1", text: "交付代码", kind: "deliverable", noopFails: true }],
      redLines: ["不删数据"],
      tier: "mid",
    },
  });
  act(s, { op: "lock_contract", track: "t1" });

  const closedWorker = {
    workerId: "wid1",
    agentId: "w1",
    track: "t1",
    goal: "实现功能",
    worktree: "/tmp/wt",
    workspaceId: "ws1",
    provider: "codex/gpt-5.4",
    leases: ["src/a.ts"],
    status: "closed" as const,
    startedAtUtc: "2026-12-16T00:00:00Z",
    endedAtUtc: "2026-12-16T00:10:00Z",
    summary: "done",
    briefed: true,
    deliveredCommit: "abc1234",
  };
  s.workers.push(closedWorker);
  assert.equal(shouldAutoReview(s, closedWorker), true);
  assert.equal(shouldAutoReview(s, { ...closedWorker, outcome: "blocked" }), false);
  assert.equal(shouldAutoReview(s, { ...closedWorker, outcome: "partial" }), false);
  assert.equal(shouldAutoReview(s, { ...closedWorker, briefed: false }), false);
  assert.equal(shouldAutoReview(s, { ...closedWorker, deliveredCommit: null }), false);

  const failVerdict = verdictSchema.parse({
    verdictId: "v1",
    track: "t1",
    revision: 1,
    attempt: 1,
    kind: "acceptance",
    reviewerAgentId: "rev1",
    reviewerProvider: "claude/opus",
    subject: { commit: "abc1234" },
    criteria: [{ evidenceId: "D1", text: "交付代码", result: "fail", measured: "x" }],
    findings: [{ title: "边界漏检", threatens: "boundary", reach: "常规", blocking: true }],
    summary: "未过",
    overall: "FAIL",
    reasons: ["D1 未通过"],
    submittedAtUtc: "2026-12-16T00:15:00Z",
  });

  // 1st routine FAIL within autoFixRounds=1 -> auto-fix.
  s.contracts[0].failStreak = 1;
  assert.equal(shouldAutoFix(s, failVerdict, cfg).auto, true);
  // 2nd FAIL exceeds default autoFixRounds=1 -> escalate to Chief.
  s.contracts[0].failStreak = 2;
  assert.equal(shouldAutoFix(s, failVerdict, cfg).auto, false);
  // Red-line violation -> escalate even on round 1.
  s.contracts[0].failStreak = 1;
  assert.equal(
    shouldAutoFix(s, { ...failVerdict, redLinesBroken: ["不删数据"] }, cfg).auto,
    false,
  );
  assert.equal(
    shouldAutoFix(
      s,
      {
        ...failVerdict,
        findings: [{ title: "触红线", detail: "", suggestion: "", threatens: "redline", reach: "a", blocking: true }],
      },
      cfg,
    ).auto,
    false,
  );
  // PASS / INCOMPLETE / autoFixRounds=0 -> never auto-fix.
  assert.equal(shouldAutoFix(s, { ...failVerdict, overall: "PASS" }, cfg).auto, false);
  assert.equal(shouldAutoFix(s, { ...failVerdict, overall: "INCOMPLETE" }, cfg).auto, false);
  assert.equal(shouldAutoFix(s, failVerdict, { ...cfg, autoFixRounds: 0 }).auto, false);
});

test("plugin-brokered Worker <-> Reviewer loop runs round 1 review and fix internally, then escalates round 2 FAIL and PASS", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-loop-")),
    repo = mkdtempSync(join(tmpdir(), "ct-loop-repo-")),
    wt = join(mkdtempSync(join(tmpdir(), "ct-loop-wt-")), "worker"),
    previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const gitWt = (...args: string[]) =>
    execFileSync("git", args, { cwd: wt, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "v1\n");
  git("add", ".");
  git("commit", "-m", "init");
  git("worktree", "add", "-b", "feat/loop", wt);
  writeFileSync(join(wt, "a.txt"), "v1-feat\n");
  gitWt("add", ".");
  gitWt("commit", "-m", "feat");
  const commit1 = gitWt("rev-parse", "HEAD");

  const hooks = new Map<string, Function>();
  const handlers = new Map<string, Function>();
  const sent: { to: string; text: string }[] = [];
  const timelineCards: { to: string; id: string }[] = [];
  const notifications: { title: string }[] = [];
  const createdAgents = new Map<string, { provider: string; status: string }>();

  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        values: { ...cfg, reviewerProvider: "claude/opus", autoFixRounds: 1 },
      }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) => handlers.set(contract.name, fn),
    notifications: {
      send: async (n: { title: string }) => {
        notifications.push(n);
      },
    },
  } as unknown as PluginServerContext);
  t.after(stop);

  const ctx = {
    paseo: {
      agents: {
        create: async (opts: { agentId: string; config: { provider: string } }) => {
          createdAgents.set(opts.agentId, { provider: opts.config.provider, status: "running" });
          return {
            send: async (text: string) => {
              sent.push({ to: opts.agentId, text });
            },
          };
        },
        ref: (id: string) => ({
          workspaceId: "w",
          archivedAt: null,
          refresh: async () => ({
            agent: {
              provider: createdAgents.get(id)?.provider ?? "gemini/pro",
              model: "m",
              status: createdAgents.get(id)?.status ?? "idle",
              archivedAt: null,
            },
          }),
          reload: async () => null,
          send: async (text: string) => {
            sent.push({ to: id, text });
          },
          timeline: {
            append: async (card: { id: string }) => {
              timelineCards.push({ to: id, id: card.id });
            },
          },
        }),
      },
      workspaces: {
        create: async () => null,
        ref: (wsId: string) => ({
          refresh: async () => ({
            workspaceDirectory: wsId === "w-worker" ? wt : repo,
            projectId: "proj-loop",
          }),
          agents: {
            create: async (opts: { agentId: string; config: { provider: string } }) => {
              createdAgents.set(opts.agentId, { provider: opts.config.provider, status: "running" });
              return {
                send: async (text: string) => {
                  sent.push({ to: opts.agentId, text });
                },
              };
            },
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!({ workspaceId: "w", action: actionSchema.parse(action) }, ctx);
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const open = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w", agentId: "chief", purpose: "interactive", tools: [] } },
    ctx,
  );
  const invoke = (name: string, agentId: string, data: unknown) =>
    open.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId: "w" } });
  await rpc({
    op: "edit_contract",
    track: "loop-t",
    fields: {
      goal: "交付模块",
      boundary: "常规输入",
      evidence: [{ id: "D1", text: "交付 a.txt", kind: "deliverable", noopFails: true }],
      redLines: ["不删库"],
      reviewer: "claude/opus",
    },
  });
  await rpc({ op: "lock_contract", track: "loop-t" });
  sent.length = 0;

  // 1. Chief dispatches Worker into its own worktree workspace.
  await invoke("ct_dispatch_worker", "chief", {
    track: "loop-t",
    goal: "实现模块",
    workspaceId: "w-worker",
    provider: "codex/gpt-5.4",
    leases: ["a.txt"],
  });
  let st = (await rpc({ op: "get_status", data: {} })).state as State;
  const w1 = st.workers.find((x) => x.status === "active")!;
  assert.equal(w1.provider, "codex/gpt-5.4");
  sent.length = 0;

  // 2. Worker closes normally -> plugin auto-dispatches Reviewer WITHOUT waking Chief!
  await invoke("ct_close_worker", w1.agentId, {
    workerId: w1.workerId,
    summary: "已提交",
    delivered: [{ evidenceId: "D1", where: `commit ${commit1}` }],
  });
  assert.equal(
    sent.filter((m) => m.to === "chief").length,
    0,
    "Chief should not be woken on routine contract Worker close",
  );
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  const rev1 = st.reviewers.find((r) => r.track === "loop-t" && !r.verdictId)!;
  assert.ok(rev1, "Reviewer should be auto-dispatched");
  assert.ok(sent.some((m) => m.to === rev1.agentId && /独立审查者/.test(m.text)));
  sent.length = 0;

  // 3. Reviewer submits round 1 FAIL -> plugin auto-sends fixBrief back to original Worker WITHOUT waking Chief!
  await invoke("ct_submit_verdict", rev1.agentId, {
    track: "loop-t",
    criteria: [{ evidenceId: "D1", result: "fail", measured: "边界未覆盖", baseline: "空改不成立" }],
    redLinesBroken: [],
    findings: [{ title: "缺少边界处理", detail: "空输入异常", suggestion: "补判空", threatens: "boundary", reach: "常规" }],
    summary: "第 1 轮未过",
  });
  assert.equal(
    sent.filter((m) => m.to === "chief").length,
    0,
    "Chief should not be woken on routine round 1 FAIL",
  );
  assert.equal(timelineCards.length, 1, "Verdict card is still appended to Chief timeline");
  assert.equal(notifications.length, 0, "No push notification spam on auto-retried round 1 FAIL");
  assert.ok(
    sent.some((m) => m.to === w1.agentId && /缺少边界处理/.test(m.text)),
    "fixBrief should be sent directly back to the original Worker",
  );
  sent.length = 0;

  // 4. Worker commits fix and closes -> plugin auto-rechecks with same reviewer WITHOUT waking Chief!
  writeFileSync(join(wt, "a.txt"), "v2\n");
  gitWt("add", ".");
  gitWt("commit", "-m", "fix");
  const commit2 = gitWt("rev-parse", "HEAD");
  st = (await rpc({ op: "get_status", data: {} })).state as State;
  const w2 = st.workers.find((x) => x.status === "active")!;
  await invoke("ct_close_worker", w2.agentId, {
    workerId: w2.workerId,
    summary: "已修复",
    delivered: [{ evidenceId: "D1", where: `commit ${commit2}` }],
  });
  assert.equal(sent.filter((m) => m.to === "chief").length, 0);
  assert.ok(sent.some((m) => m.to === rev1.agentId && /第 2 轮复验/.test(m.text)));
  sent.length = 0;

  // 5. Reviewer submits round 2 FAIL -> exceeds autoFixRounds=1 -> escalates to Chief!
  await invoke("ct_submit_verdict", rev1.agentId, {
    track: "loop-t",
    criteria: [{ evidenceId: "D1", result: "fail", measured: "仍有问题", baseline: "空改不成立" }],
    redLinesBroken: [],
    findings: [{ title: "仍有问题", detail: "复现失败", suggestion: "", threatens: "goal", reach: "常规" }],
    summary: "第 2 轮仍未过",
  });
  assert.equal(
    sent.filter((m) => m.to === "chief").length,
    1,
    "Round 2 FAIL exceeding autoFixRounds must wake Chief",
  );
  assert.equal(notifications.length, 1);
});

test("recheckBrief stops moving goalposts, dead reviewers unblock auto-review, decisions scope/compact, and isCommitMerged detects unmerged branches", async (t) => {
  // 1. recheckBrief explicitly scopes blocking findings on re-check rounds.
  const s = chief();
  act(s, { op: "edit_contract", track: "rc", fields });
  act(s, { op: "lock_contract", track: "rc" });
  const v = verdictSchema.parse({
    verdictId: "v-rc",
    track: "rc",
    revision: 1,
    attempt: 1,
    kind: "acceptance",
    reviewerAgentId: "rev-rc",
    reviewerProvider: "claude/opus",
    subject: { commit: "1111111" },
    criteria: [{ evidenceId: "E1", text: "ok", result: "fail", measured: "x" }],
    findings: [],
    summary: "fail",
    overall: "FAIL",
    reasons: ["E1 未达成"],
    submittedAtUtc: "2026-12-16T00:00:00Z",
  });
  const rb = recheckBrief(s.contracts[0], v, { sha: "2222222", round: 2, checkout: true });
  assert.match(rb, /复验轮只对三类问题判阻断/);
  assert.match(rb, /不要在复验轮无限追加新阻断/);

  // 2. A dead reviewer seat (closedReason set) does not block shouldAutoReview.
  const wClosed = {
    workerId: "w-rc",
    agentId: "wa-rc",
    track: "rc",
    goal: "done",
    worktree: "/tmp/wt",
    workspaceId: "ws",
    provider: "codex/gpt-5.4",
    leases: ["a.ts"],
    status: "closed" as const,
    startedAtUtc: "2026-12-16T00:00:00Z",
    endedAtUtc: "2026-12-16T00:05:00Z",
    summary: "done",
    briefed: true,
    deliveredCommit: "2222222",
  };
  s.workers.push(wClosed);
  s.reviewers.push({
    agentId: "rev-dead",
    track: "rc",
    revision: 1,
    provider: "claude/opus",
    commit: "2222222",
    noteLength: 0,
    createdAtUtc: "2026-12-16T00:06:00Z",
    verdictId: null,
    worktree: null,
    workspaceId: null,
    tidied: false,
    previousVerdictId: null,
    round: 1,
  });
  assert.equal(shouldAutoReview(s, wClosed), false);
  s.reviewers[0].closedReason = "会话已归档";
  assert.equal(shouldAutoReview(s, wClosed), true);

  // 3. compactStatus scopes decisions for Workers and compacts (>10) for Chief.
  for (let i = 1; i <= 12; i++) {
    act(s, {
      op: "add_decision",
      data: {
        track: i === 1 ? "global" : i === 2 ? "track-a" : `other-${i}`,
        verdict: `详细结论 ${i}`,
        evidence: `证据 ${i}`,
        ban: `禁令 ${i}`,
      },
    });
  }
  act(s, {
    op: "register_worker",
    data: { agentId: "w-scoped", track: "track-a", goal: "g", worktree: "wt/a", leases: ["a.ts"] },
  });
  const chiefStatus = compactStatus(s, s.chief!.agentId, null);
  assert.ok("decisions" in chiefStatus && !("chiefPreferences" in chiefStatus));
  assert.equal(chiefStatus.decisions.length, 12);
  assert.equal("verdict" in chiefStatus.decisions[0], false);
  assert.equal(chiefStatus.decisions[0].ban, "禁令 1");

  const workerStatus = compactStatus(s, "w-scoped", null);
  assert.ok("decisions" in workerStatus);
  assert.deepEqual(
    workerStatus.decisions.map((d) => d.track).sort(),
    ["global", "track-a"],
  );

  // 4. isCommitMerged detects unmerged feature commits vs merged commits.
  const repo = mkdtempSync(join(tmpdir(), "ct-merge-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "f.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "init");
  git("checkout", "-b", "feat/x");
  writeFileSync(join(repo, "f.txt"), "2\n");
  git("add", ".");
  git("commit", "-m", "feat");
  const featSha = git("rev-parse", "HEAD");
  git("checkout", "main");
  assert.equal(await isCommitMerged(repo, featSha), false);
  git("merge", "--ff-only", "feat/x");
  assert.equal(await isCommitMerged(repo, featSha), true);
});

test("schedules wake Chief only on CRITICAL/FAILED; WATCH and WARNING stay quiet in Hub Inbox attention", () => {
  // 1. Default on_issue policy: only CRITICAL and FAILED wake Chief.
  assert.equal(shouldNotifyChief("on_issue", "HEALTHY"), false);
  assert.equal(shouldNotifyChief("on_issue", "NO_MATERIAL_CHANGE"), false);
  assert.equal(shouldNotifyChief("on_issue", "WATCH"), false);
  assert.equal(shouldNotifyChief("on_issue", "WARNING"), false);
  assert.equal(shouldNotifyChief("on_issue", "CRITICAL"), true);
  assert.equal(shouldNotifyChief("on_issue", "FAILED"), true);
  assert.equal(shouldNotifyChief("off", "CRITICAL"), false);
  assert.equal(shouldNotifyChief("always", "HEALTHY"), true);

  // 2. Chief instructions only carry urgent (CRITICAL/FAILED) schedules; Hub Inbox collects WARNING/WATCH quietly.
  const s = chief();
  s.root = "/tmp/quiet-patrol";
  const mkSched = (id: string, verdict: "WATCH" | "WARNING" | "CRITICAL" | "HEALTHY") =>
    scheduleRecordSchema.parse({
      scheduleId: id,
      name: id,
      cron: "0 * * * *",
      notifyPolicy: "on_issue",
      lastReport: {
        runId: `r-${id}`,
        verdict,
        summary: `summary ${id}`,
        findings: [],
        acked: verdict === "HEALTHY",
        source: "tool",
      },
    });
  s.schedules = [
    mkSched("sc-ok", "HEALTHY"),
    mkSched("sc-watch", "WATCH"),
    mkSched("sc-warn", "WARNING"),
    mkSched("sc-crit", "CRITICAL"),
  ];

  const chiefPrompt = instructions(s, s.chief!.agentId);
  assert.match(chiefPrompt, /sc-crit/);
  assert.doesNotMatch(chiefPrompt, /sc-watch/);
  assert.doesNotMatch(chiefPrompt, /sc-warn/);

  const inbox = buildInbox([s]);
  assert.deepEqual(
    inbox.byGroup.blocker.map((x) => x.kind === "schedule_issue" ? x.schedule.scheduleId : x.kind),
    ["sc-crit"],
  );
  assert.deepEqual(
    inbox.byGroup.attention.map((x) => x.kind === "schedule_issue" ? x.schedule.scheduleId : x.kind),
    ["sc-warn", "sc-watch"],
  );
  // WATCH is collected in attention without lighting up the red badge; WARNING and CRITICAL count in badge.
  const watchItem = inbox.byGroup.attention.find(
    (x) => x.kind === "schedule_issue" && x.schedule.scheduleId === "sc-watch",
  )!;
  const warnItem = inbox.byGroup.attention.find(
    (x) => x.kind === "schedule_issue" && x.schedule.scheduleId === "sc-warn",
  )!;
  assert.equal(watchItem.countsInBadge, false);
  assert.equal(warnItem.countsInBadge, true);
});

test("multi-line /contract outside code fences opens contractRequest and unblocks ct_draft_contract", async (t) => {
  assert.equal(
    extractInlineContractRequest(
      "/home/pc/.gemini/brain/plan.md\n/contract 按这份方案推进",
    ),
    "/home/pc/.gemini/brain/plan.md\n按这份方案推进",
  );
  assert.equal(
    extractInlineContractRequest("/home/pc/.gemini/brain/plan.md\n  /contract  "),
    "/home/pc/.gemini/brain/plan.md",
  );
  assert.equal(
    extractInlineContractRequest("示例：\n```\n/contract 不要触发\n```\n普通说明"),
    null,
  );
  assert.equal(
    extractInlineContractRequest("📝 用户要求这件事走契约流程\n/contract 系统消息不重复触发"),
    null,
  );

  const home = mkdtempSync(join(tmpdir(), "ct-inline-contract-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  let latestUserText = "/tmp/plan.md\n/contract 验证假设 A 与基线同窗对称";
  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { provider: "antigravity", model: "m", status: "idle" },
          }),
          workspaceId: "w",
          archivedAt: null,
          send: async () => {},
          reload: async () => null,
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "t-inline-1",
                  seqStart: 1,
                  item: { type: "user_message", text: latestUserText },
                },
              ],
            }),
          },
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const chiefOpen = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "chief",
        purpose: "interactive",
        tools: [],
      },
    },
    ctx,
  );
  const draftTool = chiefOpen.tools.find(
    (tool: { name: string }) => tool.name === "ct_draft_contract",
  );
  // Even before agent.turn.before runs, draft_contract syncs the timeline fallback race-freely.
  const res = await draftTool.execute(
    {
      track: "hyp-a",
      kind: "study",
      goal: "验证假设 A",
      boundary: "仅读离线样本",
      evidence: [
        {
          id: "E1",
          kind: "deliverable",
          text: "输出同窗对照脚本与结果 JSON",
          noopFails: true,
        },
        {
          id: "E2",
          kind: "measure",
          text: "独立复跑确认零时间穿越且样本数一致",
          noopFails: true,
        },
      ],
      redLines: ["不碰线上配置"],
    },
    { ...ctx, agent: { id: "chief", workspaceId: "w" } },
  );
  assert.match(res.text, /草稿已保存/);
  latestUserText = "普通对话";
});

test("read-only Advisor sessions and side-session handoff bridge keep manual sessions clean until promoted", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-advisor-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const sent: Array<{ to: string; text: string }> = [];
  const created: Array<{ id: string; provider: string; title: string }> = [];
  const reloaded: string[] = [];
  const ctx = {
    paseo: {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "antigravity", status: "ready", enabled: true },
            { provider: "codex", status: "ready", enabled: true },
          ],
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              provider: id === "chief" ? "antigravity" : "claude",
              model: "m",
              status: "idle",
            },
          }),
          workspaceId: "w",
          archivedAt: null,
          send: async (text: string) => {
            sent.push({ to: id, text });
          },
          reload: async () => {
            reloaded.push(id);
            return null;
          },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ workspaceDirectory: home }),
          agents: {
            create: async (opts: {
              agentId: string;
              config: { provider: string };
              title: string;
            }) => {
              created.push({
                id: opts.agentId,
                provider: opts.config.provider,
                title: opts.title,
              });
              return {
                id: opts.agentId,
                send: async (text: string) => {
                  sent.push({ to: opts.agentId, text });
                },
              };
            },
          },
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  const open = (agentId: string) =>
    hooks.get("agent.open.before")!(
      {
        request: {
          workspaceId: "w",
          agentId,
          purpose: "interactive",
          tools: [],
        },
      },
      ctx,
    );

  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  // Ordinary hand-opened session remains completely untouched.
  assert.equal(await open("manual-chat"), undefined);

  // Opening an Advisor picks a cross-family provider (codex != antigravity) and injects only 2 bridge tools.
  const opened = await rpc({ op: "open_advisor", preset: "audit" });
  assert.ok(opened.agentId);
  assert.equal(created[0].provider, "codex");
  assert.match(created[0].title, /独立查账/);
  const advisorOpen = await open(opened.agentId);
  assert.deepEqual(
    advisorOpen.tools.map((tool: { name: string }) => tool.name),
    ["ct_get_status", "ct_handoff_to_chief"],
  );
  assert.match(advisorOpen.appendSystemPrompt.join("\n"), /只读参谋会话/);

  // User clicks a handoff action in the manual session: promotes & reloads it, and prompts it to hand off.
  await rpc({
    op: "prompt_handoff",
    agentId: "manual-chat",
    kind: "contract",
  });
  assert.ok(reloaded.includes("manual-chat"));
  const promotedOpen = await open("manual-chat");
  assert.deepEqual(
    promotedOpen.tools.map((tool: { name: string }) => tool.name),
    ["ct_get_status", "ct_handoff_to_chief"],
  );
  const handoffTool = promotedOpen.tools.find(
    (tool: { name: string }) => tool.name === "ct_handoff_to_chief",
  );
  await handoffTool.execute(
    {
      kind: "contract",
      track: "ws-feed",
      summary: "切换订单薄订阅至独立心跳连接",
      artifacts: ["/tmp/spec.md"],
    },
    { ...ctx, agent: { id: "manual-chat", workspaceId: "w" } },
  );
  const afterContractHandoff = (await rpc({ op: "get_status", data: {} }))
    .state as State;
  assert.match(afterContractHandoff.contractRequest?.requirement ?? "", /ws-feed/);
  assert.match(afterContractHandoff.contractRequest?.requirement ?? "", /\/tmp\/spec\.md/);
  assert.ok(
    sent.some(
      (m) => m.to === "chief" && /旁路参谋转交 · 契约需求/.test(m.text),
    ),
  );

  // Submitting a decision tombstone proposal goes into Hub Inbox approvals without waking Chief.
  const chiefSentBefore = sent.filter((m) => m.to === "chief").length;
  await handoffTool.execute(
    {
      kind: "decision",
      track: "global",
      verdict: "放弃裸轮询",
      evidence: "实测 p99 延迟超标 4 倍",
      ban: "禁止在高频链路新增 REST 轮询",
    },
    { ...ctx, agent: { id: "manual-chat", workspaceId: "w" } },
  );
  assert.equal(sent.filter((m) => m.to === "chief").length, chiefSentBefore);
  const afterDecision = (await rpc({ op: "get_status", data: {} }))
    .state as State;
  assert.equal(afterDecision.decisions.at(-1)?.status, "proposed");
});

test("Chief reconciles insights without self-notify loop and proposes sentinel updates for user approval", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-reconcile-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const sent: Array<{ to: string; text: string }> = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { provider: "antigravity", model: "m", status: "idle" },
          }),
          workspaceId: "w",
          archivedAt: null,
          send: async (text: string) => {
            sent.push({ to: id, text });
          },
          reload: async () => null,
          timeline: { append: async () => {} },
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  const chiefOpen = await hooks.get("agent.open.before")!(
    {
      request: {
        workspaceId: "w",
        agentId: "chief",
        purpose: "interactive",
        tools: [],
      },
    },
    ctx,
  );
  const invoke = (name: string, data: unknown) =>
    chiefOpen.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: "chief", workspaceId: "w" } });

  // Seed a patrol insight and a sentinel.
  await rpc({
    op: "submit_report",
    data: {
      scheduleId: "patrol-1",
      verdict: "HEALTHY",
      summary: "一切正常",
      insights: [
        {
          headline: "归档冷日志可节省七成磁盘",
          observed: "最近 30 天冷日志占 42GB",
          implication: "磁盘水位下周会触顶",
          suggestion: "按周压缩归档至冷存储",
          confidence: "confident",
        },
      ],
    },
  });
  await rpc({
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: {
        sentinelId: "s-env",
        name: "环境连通检查",
        command: "false",
        when: "interval",
        severity: "warning",
      },
    },
  });

  const statusRes = JSON.parse((await invoke("ct_get_status", {})).text);
  assert.equal(statusRes.insights.length, 1);
  assert.equal(statusRes.sentinels.length, 1);
  const insightId = statusRes.insights[0].insightId;

  // Chief calling ct_decide_insight("adopt") updates ledger WITHOUT sending "用户采纳了一条巡检洞见" back to Chief.
  const sentBefore = sent.length;
  await invoke("ct_decide_insight", { insightId, decision: "adopt" });
  assert.equal(sent.length, sentBefore);
  const afterInsight = (await rpc({ op: "get_status", data: {} })).state as State;
  assert.equal(afterInsight.insights[0].status, "adopted");

  // Chief proposes an updated sentinel command -> shows up in buildInbox approval -> user approves & runs it!
  await invoke("ct_propose_sentinel", {
    sentinelId: "s-env",
    command: "true",
    reason: "dev 节点已迁移为 staging，更新检查命令",
  });
  const withProposal = (await rpc({ op: "get_status", data: {} })).state as State;
  const inbox = buildInbox([withProposal]);
  assert.ok(
    inbox.byGroup.approval.some(
      (item) =>
        item.kind === "sentinel_proposed" && item.sentinel.sentinelId === "s-env",
    ),
  );
  const approved = (
    await rpc({
      op: "manage_sentinel",
      data: { action: "approve_proposal", sentinelId: "s-env" },
    })
  ).state as State;
  const updatedSentinel = approved.sentinels.find((x) => x.sentinelId === "s-env")!;
  assert.equal(updatedSentinel.command, "true");
  assert.equal(updatedSentinel.proposedCommand, null);
  assert.equal(updatedSentinel.lastOk, true);
});

test("sentinel failThreshold debounces transient blips, active dirty Worker suppresses dirty-tree sentinel, and submit_verdict rejects misspelled criterion keys", async (t) => {
  // 1. Strict criterion schema catches misspelled keys like measured_actual immediately.
  assert.throws(() =>
    toolInputs.submit_verdict.parse({
      track: "t",
      summary: "ok",
      criteria: [
        {
          evidenceId: "E1",
          result: "pass",
          measured_actual: "123ms",
        },
      ],
    }),
  );

  // 2. Model-level failThreshold debounce: 1st failure with failThreshold=2 opens no alert; 2nd opens alert.
  const s = chief();
  s.root = "/tmp/debounce";
  apply(
    s,
    actionSchema.parse({
      op: "manage_sentinel",
      data: {
        action: "upsert",
        sentinel: {
          sentinelId: "s-net",
          name: "远端心跳",
          command: "check-net",
          when: "interval",
          severity: "critical",
          failThreshold: 2,
        },
      },
    }),
    cfg,
  );
  apply(
    s,
    actionSchema.parse({
      op: "record_sentinel",
      sentinelId: "s-net",
      ok: false,
      output: "timeout 1",
    }),
    cfg,
  );
  assert.equal(s.sentinels[0].failCount, 1);
  assert.equal(s.sentinels[0].lastOk, null);
  assert.equal(buildInbox([s]).byGroup.blocker.length, 0);

  // Second consecutive failure crosses threshold=2 and surfaces in Hub Inbox blocker.
  apply(
    s,
    actionSchema.parse({
      op: "record_sentinel",
      sentinelId: "s-net",
      ok: false,
      output: "timeout 2",
    }),
    cfg,
  );
  assert.equal(s.sentinels[0].failCount, 2);
  assert.equal(s.sentinels[0].lastOk, false);
  assert.equal(buildInbox([s]).byGroup.blocker.length, 1);

  // 3. Integration check: active Worker modifying main repo suppresses dirty-tree sentinel false alarm.
  const home = mkdtempSync(join(tmpdir(), "ct-dirty-sentinel-"));
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  writeFileSync(join(repo, "a.txt"), "clean\n");
  git("add", ".");
  git("commit", "-m", "init");

  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const sent: string[] = [];
  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { provider: "antigravity", model: "m", status: "running" },
          }),
          workspaceId: "w",
          archivedAt: null,
          send: async (text: string) => {
            sent.push(text);
          },
          reload: async () => null,
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => ({ workspaceDirectory: repo }) }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({
    op: "register_worker",
    data: {
      agentId: "w1",
      track: "daily",
      goal: "编辑文件",
      worktree: repo,
      leases: ["a.txt"],
    },
  });
  await rpc({
    op: "manage_sentinel",
    data: {
      action: "upsert",
      sentinel: {
        sentinelId: "s-clean",
        name: "主干干净检查",
        command: 'test -z "$(git status --porcelain)" || (echo "working tree dirty" >&2; exit 1)',
        when: "interval",
        severity: "warning",
      },
    },
  });
  // Make repo dirty while active Worker w1 holds an in-root lease.
  writeFileSync(join(repo, "a.txt"), "dirty-in-flight\n");
  const duringWorker = (
    await rpc({
      op: "manage_sentinel",
      data: { action: "run", sentinelId: "s-clean" },
    })
  ).state as State;
  assert.equal(duringWorker.sentinels[0].lastOk, null);
  assert.match(duringWorker.sentinels[0].lastOutput, /暂缓未提交改动告警/);
  assert.equal(sent.filter((m) => /哨兵「主干干净检查」未通过/.test(m)).length, 0);
});

test("Worker running->idle waits one scan grace window under same Chief, while running->error wakes Chief immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_700_000_000_000 });
  const home = mkdtempSync(join(tmpdir(), "ct-idle-grace-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const workerStates: Record<string, string> = { w1: "running", w2: "running" };
  const sentToChief: string[] = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              provider: "antigravity",
              model: "m",
              status: workerStates[id] ?? "idle",
            },
          }),
          workspaceId: "w",
          archivedAt: null,
          send: async (text: string) => {
            if (id === "chief") sentToChief.push(text);
          },
          reload: async () => null,
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => ({ workspaceDirectory: "" }) }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );
  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({
    op: "register_worker",
    data: {
      agentId: "w1",
      track: "t1",
      goal: "常规收工",
      worktree: join(home, "wt1"),
      leases: ["l1"],
    },
  });
  await rpc({
    op: "register_worker",
    data: {
      agentId: "w2",
      track: "t2",
      goal: "异常崩溃",
      worktree: join(home, "wt2"),
      leases: ["l2"],
    },
  });
  const countBefore = sentToChief.length;

  // w1 finishes normally (idle), w2 crashes (error).
  workerStates.w1 = "idle";
  workerStates.w2 = "error";
  t.mock.timers.tick(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  // First scan: w2 (error) notifies immediately; w1 (idle) waits quietly during grace window!
  assert.equal(
    sentToChief.slice(countBefore).filter((m) => /\[t1\]/.test(m)).length,
    0,
  );
  assert.equal(
    sentToChief.slice(countBefore).filter((m) => /\[t2\][\s\S]*error/.test(m)).length,
    1,
  );

  // If w1 stays unclosed past the grace window, the next scan nudges Chief once.
  t.mock.timers.tick(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    sentToChief.slice(countBefore).filter((m) => /\[t1\][\s\S]*idle/.test(m)).length,
    1,
  );
});

test("flat manage_base JSON schema, auto-noopFails agent draft, idempotent register_worker, bare provider resolution, orphan review state cleanup, and legacy JSON compatibility", async (t) => {
  // 1. Flat JSON schema for ct_manage_base (root type: "object", no root oneOf).
  const baseSchema = z.toJSONSchema(toolInputs.manage_base) as Record<string, unknown>;
  assert.equal(baseSchema.type, "object");
  assert.equal("oneOf" in baseSchema, false);

  // 2. Legacy config & state JSON strip retired keys and degrade "promoted" finding status cleanly.
  const parsedCfg = configSchema.parse({
    autoRename: true,
    maxCompacts: 1,
    maxAgeHours: 8,
    warnTurns: 36,
    hardTurns: 50,
    auditPaths: ["docs/audit.md"],
    deniedCommandPatterns: ["rm\\s+-rf"],
    notifyChief: true,
  });
  assert.equal("auditPaths" in parsedCfg, false);
  assert.equal("deniedCommandPatterns" in parsedCfg, false);
  assert.equal("maxAgeHours" in parsedCfg, false);

  // 3. Idempotent register_worker on same active agentId, while still guarding lease conflicts.
  const s = chief();
  act(s, register);
  assert.equal(s.workers.length, 1);
  act(s, {
    op: "register_worker",
    data: {
      ...register.data,
      goal: "updated goal",
      leases: ["DB/Orders", "DB/Positions"],
    },
  });
  assert.equal(s.workers.length, 1);
  assert.equal(s.workers[0].goal, "updated goal");
  assert.deepEqual(s.workers[0].leases, ["DB/Orders", "DB/Positions"]);
  assert.throws(
    () =>
      act(s, {
        op: "register_worker",
        data: { ...register.data, agentId: "other_worker" },
      }),
    /冲突/,
  );

  // 4. Orphan review-checkout JSON pruning on startup + legacy state disk load + tool integration.
  const home = mkdtempSync(join(tmpdir(), "ct-group12-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  const dataDir = join(home, "plugin-data", "paseo-control-tower");
  const seedStore = new Store(dataDir);
  const orphanPath = seedStore.file("orphan-rev");
  writeFileSync(
    orphanPath,
    JSON.stringify({
      ...empty("orphan-rev"),
      root: join(home, "plugin-data", "paseo-control-tower-reviews", "rev-abc"),
    }),
  );
  const projectRepo = join(home, "repo");
  mkdirSync(projectRepo, { recursive: true });
  const legacyPath = seedStore.file("w");
  writeFileSync(
    legacyPath,
    JSON.stringify({
      ...empty("w"),
      root: projectRepo,
      auditFiles: [{ path: "docs/old.md", sha256: "abc", mtimeUtc: "2026-01-01T00:00:00Z", ackedSha256: null }],
      redAlerts: [{ alertId: "r1", message: "legacy", source: "m", status: "open", createdAtUtc: "2026-01-01T00:00:00Z" }],
      deniedCommandPatterns: ["rm -rf"],
      schedules: [
        {
          scheduleId: "sc1",
          name: "Nightly",
          kind: "patrol",
          tier: "critical",
          cron: "0 3 * * *",
          status: "active",
          lastReport: {
            runId: "run1",
            status: "succeeded",
            verdict: "WATCH",
            summary: "ok",
            findings: [
              {
                id: "f1",
                severity: "warning",
                title: "Legacy promoted finding",
                detail: "d",
                status: "promoted",
              },
            ],
          },
        },
      ],
    }),
  );

  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  // Orphan review state file is deleted immediately on startup; legacy project file survives & parses cleanly.
  assert.equal(existsSync(orphanPath), false);
  assert.equal(existsSync(legacyPath), true);

  const createdAgents: { agentId: string; provider: string }[] = [];
  const ctx = {
    paseo: {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "codex",
              status: "ready",
              enabled: true,
              models: [
                { id: "gpt-5.3-codex", isDefault: false, isSelectable: true },
                { id: "gpt-5.4", isDefault: true, isSelectable: true },
              ],
            },
          ],
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { provider: "antigravity", model: "gemini-3.1-pro", status: "running" },
          }),
          workspaceId: "w",
          archivedAt: null,
          send: async () => {},
          reload: async () => null,
        }),
      },
      workspaces: {
        ref: (wid: string) => ({
          refresh: async () => ({
            workspaceDirectory:
              wid === "w-review"
                ? join(home, "plugin-data", "paseo-control-tower-reviews", "rev-live")
                : projectRepo,
          }),
          agents: {
            create: async ({
              agentId,
              config,
            }: {
              agentId: string;
              config: { provider: string };
            }) => {
              createdAgents.push({ agentId, provider: config.provider });
              return { id: agentId, send: async () => {} };
            },
          },
        }),
      },
    },
  };

  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );

  const loaded = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(loaded.schedules[0].lastReport?.findings[0].status, "open");
  assert.equal("auditFiles" in loaded, false);
  assert.equal("redAlerts" in loaded, false);

  // Opening an agent inside a review checkout workspace does not create a new orphan state JSON.
  await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w-review", agentId: "rev-temp", purpose: "interactive", tools: [] } },
    ctx,
  );
  assert.equal(existsSync(seedStore.file("w-review")), false);

  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({ op: "start_contract", requirement: "小步改造并验证自动补 noopFails 与裸 provider 解析" });

  const open = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w", agentId: "chief", purpose: "interactive", tools: [] } },
    ctx,
  );
  const invoke = (name: string, agentId: string, data: unknown) =>
    open.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId: "w" } });

  // User edit_contract omitting noopFails still leaves draft with lockBlockers preventing lock.
  await rpc({
    op: "edit_contract",
    track: "manual-draft",
    fields: {
      goal: "测试人工编辑不偷偷篡改 noopFails",
      boundary: "仅限 src/manual.ts",
      redLines: ["不破坏兼容"],
      evidence: [{ text: "单测全绿", kind: "measure" }],
    },
  });
  await assert.rejects(
    rpc({ op: "lock_contract", track: "manual-draft" }),
    /什么都不改时不成立/,
  );

  // Chief ct_draft_contract omitting noopFails auto-marks primary measure evidence so lock succeeds!
  await invoke("ct_draft_contract", "chief", {
    track: "fast-track",
    goal: "验证 Chief 省略 noopFails 时自动标记核心实证并可顺利锁定",
    boundary: "仅限 src/fast.ts",
    redLines: ["不触碰无关模块"],
    evidence: [
      { id: "E1", text: "新逻辑基准实测通过", kind: "measure" },
    ],
  });
  let st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  let fastContract = st.contracts.find((c) => c.track === "fast-track")!;
  assert.equal(fastContract.draft?.evidence[0].noopFails, true);
  await rpc({ op: "lock_contract", track: "fast-track" });
  st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  fastContract = st.contracts.find((c) => c.track === "fast-track")!;
  assert.equal(fastContract.locked?.evidence[0].noopFails, true);

  // ct_manage_base works via flat schema (set + validation + archive).
  const basePath = join(projectRepo, "base.json");
  writeFileSync(basePath, '{"ok":true}\n');
  await assert.rejects(
    invoke("ct_manage_base", "chief", { action: "set", baseId: "b1", title: "缺少位置" }),
    /location/,
  );
  await invoke("ct_manage_base", "chief", {
    action: "set",
    baseId: "b1",
    title: "权威样本",
    location: "base.json",
    usage: "只读对照",
  });
  st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(st.bases.find((b) => b.baseId === "b1")?.status, "active");
  await invoke("ct_manage_base", "chief", { action: "archive", baseId: "b1" });
  st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(st.bases.find((b) => b.baseId === "b1")?.status, "archived");

  // ct_dispatch_worker resolves bare "codex" -> "codex/gpt-5.4", and ct_close_worker accepts >300-char where.
  await invoke("ct_dispatch_worker", "chief", {
    track: "fast-track",
    workspaceId: "w",
    provider: "codex",
    goal: "执行改造并提交详细证据定位",
    leases: ["src/fast.ts"],
  });
  assert.equal(createdAgents.at(-1)?.provider, "codex/gpt-5.4");
  const dispatchedWorker = createdAgents.at(-1)!.agentId;
  st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const activeWorker = st.workers.find((w) => w.agentId === dispatchedWorker)!;
  const workerOpen = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "w", agentId: dispatchedWorker, purpose: "interactive", tools: [] } },
    ctx,
  );
  const closeTool = workerOpen.tools.find((tool: { name: string }) => tool.name === "ct_close_worker");
  const longWhere = "artifacts/benchmark-report.json :: " + "x".repeat(900);
  await closeTool.execute(
    {
      workerId: activeWorker.workerId,
      summary: "完成改造并附完整路径与指标",
      delivered: [{ evidenceId: "E1", where: longWhere }],
    },
    { ...ctx, agent: { id: dispatchedWorker, workspaceId: "w" } },
  );
  st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const closedWorker = st.workers.find((w) => w.agentId === dispatchedWorker)!;
  assert.equal(closedWorker.status, "closed");
  assert.equal(closedWorker.delivered?.[0].where.length, longWhere.length);
});

test("tower.pills streams compact scope summaries and deduplicates unrelated state updates", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ct-pills-stream-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: () => {},
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const pushed: Array<Array<{
    scopeId: string;
    chiefAgentId: string | null;
    activeWorkerAgentIds: string[];
    advisorAgentIds: string[];
    draftTracks: string[];
  }>> = [];
  const ac = new AbortController();
  const streamDone = handlers.get("tower.pills")!(
    {},
    {
      signal: ac.signal,
      push: async (payload: (typeof pushed)[number]) => {
        pushed.push(payload);
      },
    },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0], []);

  const ctx = {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { provider: "codex", model: "m", status: "running" },
          }),
          workspaceId: "wks_abc",
          archivedAt: null,
          send: async () => {},
          reload: async () => null,
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            projectId: "proj-1",
            projectRootPath: "/tmp/proj-1",
          }),
        }),
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "wks_abc", action: actionSchema.parse(action) },
      ctx,
    );

  await rpc({ op: "crown", agentId: "chief-1", label: "Chief" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pushed.length, 2);
  assert.deepEqual(pushed[1], [
    {
      scopeId: "project:proj-1",
      root: "/tmp/proj-1",
      chiefAgentId: "chief-1",
      activeWorkerAgentIds: [],
      advisorAgentIds: [],
      draftTracks: [],
    },
  ]);

  // Unrelated mutation (e.g. adding a base) must NOT emit a duplicate pill summary frame.
  await rpc({
    op: "manage_base",
    data: {
      action: "set",
      baseId: "b1",
      title: "Base",
      location: "data.csv",
      usage: "read-only",
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pushed.length, 2);

  // Active worker + draft contract changes emit immediately.
  await rpc({
    op: "register_worker",
    data: {
      agentId: "worker-1",
      track: "t1",
      goal: "fix",
      worktree: "/tmp/proj-1",
      leases: ["a.ts"],
    },
  });
  await rpc({ op: "start_contract", requirement: "add tests" });
  await rpc({
    op: "draft_contract",
    data: {
      track: "t1",
      goal: "add tests",
      boundary: "tests only",
      evidence: [{ id: "E1", text: "tests pass" }],
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  const latest = pushed.at(-1)![0];
  assert.equal(latest.chiefAgentId, "chief-1");
  assert.deepEqual(latest.activeWorkerAgentIds, ["worker-1"]);
  assert.deepEqual(latest.draftTracks, ["t1"]);

  ac.abort();
  await streamDone;
});

test("background scan auto-archives settled workers, closed delegated sessions, and dead reviewers while preserving reusable briefed workers", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_700_000_000_000 });
  const home = mkdtempSync(join(tmpdir(), "ct-auto-archive-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: cfg }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
  } as unknown as PluginServerContext);
  t.after(stop);

  const statuses: Record<string, string> = {
    chief: "idle",
    "w-routine": "running",
    "w-contract-1": "idle",
    "w-contract-2": "idle",
    "kid-idle": "idle",
    "kid-closed": "closed",
    "rev-dead": "closed",
  };
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const ctx = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              provider: "antigravity",
              model: "m",
              status: statuses[id] ?? "idle",
              archivedAt: archivedAgents.includes(id)
                ? new Date().toISOString()
                : null,
              cwd: id === "rev-dead" ? join(home, "plugin-data", "paseo-control-tower-reviews", id) : home,
            },
          }),
          workspaceId: id === "rev-dead" ? "wks-rev-dead" : "w",
          archivedAt: archivedAgents.includes(id) ? new Date().toISOString() : null,
          archive: async () => {
            archivedAgents.push(id);
            return { archivedAt: new Date().toISOString() };
          },
          send: async () => {},
          reload: async () => null,
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => ({ workspaceDirectory: "" }) }),
        archive: async (wid: string) => {
          archivedWorkspaces.push(wid);
        },
      },
    },
  };
  const rpc = (action: unknown) =>
    handlers.get("tower.control")!(
      { workspaceId: "w", action: actionSchema.parse(action) },
      ctx,
    );

  await rpc({ op: "crown", agentId: "chief", label: "Chief" });

  // Chief prompt reminds Chief to archive delegated research/read-only child sessions.
  const chiefOpen = await hooks.get("agent.open.before")!(
    {
      request: {
        agentId: "chief",
        workspaceId: "w",
        tools: [],
        appendSystemPrompt: [],
      },
    },
    ctx,
  );
  assert.match(chiefOpen.appendSystemPrompt.join("\n"), /archive_agent/);

  // Open two delegated child sessions under Chief (one idle, one closed).
  for (const kid of ["kid-idle", "kid-closed"]) {
    await hooks.get("agent.open.before")!(
      {
        request: {
          agentId: kid,
          workspaceId: "w",
          labels: { "paseo.parent-agent-id": "chief" },
          tools: [],
          appendSystemPrompt: [],
        },
      },
      ctx,
    );
  }

  // Register and close a routine (non-contract) worker that is still finishing its turn (running).
  await rpc({
    op: "register_worker",
    data: {
      agentId: "w-routine",
      track: "routine",
      goal: "quick fix",
      worktree: home,
      leases: ["a.ts"],
    },
  });
  let st = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const routineWorkerId = st.workers.find((w) => w.agentId === "w-routine")!.workerId;
  await rpc({
    op: "close_worker",
    data: { workerId: routineWorkerId, summary: "done" },
  });

  // Seed a locked contract with a closed briefed worker (eligible for sameWorker reuse) and a dead reviewer.
  const storePath = new Store(join(home, "plugin-data", "paseo-control-tower")).file("w");
  const persisted = JSON.parse(readFileSync(storePath, "utf8")) as State;
  const nowIso = new Date().toISOString();
  persisted.contracts.push(
    contractSchema.parse({
      track: "t-contract",
      revision: 1,
      locked: {
        kind: "delivery",
        goal: "ship feature",
        boundary: "src/**",
        redLines: [],
        evidence: [{ id: "E1", text: "works", kind: "deliverable", noopFails: false }],
      },
      draft: null,
      lockedAtUtc: nowIso,
      archivedAtUtc: null,
      halted: false,
    }),
  );
  persisted.workers.push({
    workerId: "wk-c1",
    agentId: "w-contract-1",
    track: "t-contract",
    goal: "first attempt",
    worktree: home,
    leases: ["b.ts"],
    status: "closed",
    startedAtUtc: nowIso,
    endedAtUtc: nowIso,
    summary: "done",
    briefed: true,
  });
  persisted.reviewers.push({
    agentId: "rev-dead",
    track: "t-contract",
    revision: 1,
    provider: "codex/gpt-5.4",
    commit: "abc123",
    noteLength: 0,
    createdAtUtc: nowIso,
    verdictId: null,
    worktree: null,
    workspaceId: "wks-rev-dead",
    tidied: false,
    previousVerdictId: null,
    round: 1,
  });
  writeFileSync(storePath, JSON.stringify(persisted));

  const flush = async () => {
    for (let i = 0; i < 6; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
  };

  // First tick: kid-closed & rev-dead (plus its workspace) are archived;
  // w-routine is still running so NOT archived; kid-idle is idle so NOT archived;
  // w-contract-1 is kept for sameWorker reuse.
  t.mock.timers.tick(30_000);
  await flush();
  assert.ok(archivedAgents.includes("kid-closed"), "closed delegated session archived");
  assert.ok(!archivedAgents.includes("kid-idle"), "idle delegated session preserved");
  assert.ok(archivedAgents.includes("rev-dead"), "dead reviewer agent archived");
  assert.ok(archivedWorkspaces.includes("wks-rev-dead"), "dead reviewer workspace archived");
  assert.ok(!archivedAgents.includes("w-routine"), "running worker not interrupted");
  assert.ok(!archivedAgents.includes("w-contract-1"), "latest briefed worker kept for reuse");

  // Once w-routine becomes idle and passes the 2-minute grace window, it is archived.
  statuses["w-routine"] = "idle";
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30_000);
    await flush();
  }
  assert.ok(archivedAgents.includes("w-routine"), "settled routine worker archived after grace");
  assert.ok(!archivedAgents.includes("w-contract-1"), "briefed worker still kept within 24h");

  // When a newer worker supersedes w-contract-1 on the same track, w-contract-1 is archived on next tick.
  const persisted2 = JSON.parse(readFileSync(storePath, "utf8")) as State;
  persisted2.workers.push({
    workerId: "wk-c2",
    agentId: "w-contract-2",
    track: "t-contract",
    goal: "second attempt",
    worktree: home,
    leases: ["b.ts"],
    status: "active",
    startedAtUtc: new Date().toISOString(),
    endedAtUtc: null,
    summary: "",
    briefed: true,
  });
  writeFileSync(storePath, JSON.stringify(persisted2));

  t.mock.timers.tick(30_000);
  await flush();
  assert.ok(archivedAgents.includes("w-contract-1"), "superseded briefed worker archived");
  assert.ok(!archivedAgents.includes("w-contract-2"), "active worker never archived");
});

test("session pathology fixes: interleaved autoLock split, cross-provider auto-review fallback & visible error, worktree lease rebasing, scoped deliverables, incremental changeSize, queue-full breaker, re-archive & merged worktree cleanup", async (t) => {
  // 1. Worktree-prefixed absolute leases cannot bypass shared read-only bases or sibling worktree conflicts,
  //    while disjoint sub-module leases in separate worktrees run in parallel.
  const s = chief();
  s.root = "/repo/quant";
  act(s, {
    op: "manage_base",
    data: {
      action: "set",
      baseId: "feed-v1",
      title: "冻结行情基座",
      location: "src/shadow/input/testnet",
      usage: "只读复用",
    },
  });
  // Broad worktree lease `/worktrees/exec/src` overlaps `src/shadow/input/testnet` once rebased onto `/repo/quant`!
  assert.throws(
    () =>
      act(s, {
        op: "register_worker",
        data: {
          agentId: "w-broad",
          track: "exec",
          goal: "偷懒锁整个 src",
          worktree: "/worktrees/exec",
          leases: ["/worktrees/exec/src"],
        },
      }),
    /共享只读基座保护/,
  );
  // Narrow lease outside base succeeds; second worktree trying the same module conflicts; disjoint module succeeds!
  act(s, {
    op: "register_worker",
    data: {
      agentId: "w-exec",
      track: "exec",
      goal: "执行器",
      worktree: "/worktrees/exec",
      leases: ["/worktrees/exec/src/bin/exec"],
    },
  });
  assert.throws(
    () =>
      act(s, {
        op: "register_worker",
        data: {
          agentId: "w-dup",
          track: "exec",
          goal: "同模块冲突",
          worktree: "/worktrees/dup",
          leases: ["/worktrees/dup/src/bin/exec/main.rs"],
        },
      }),
    /租约冲突/,
  );
  act(s, {
    op: "register_worker",
    data: {
      agentId: "w-ledger",
      track: "exec",
      goal: "独立账本模块",
      worktree: "/worktrees/ledger",
      leases: ["/worktrees/ledger/src/testnet_ledger.rs"],
    },
  });
  assert.equal(s.workers.filter((w) => w.status === "active").length, 2);

  // 2. lockContract resets attempts=0 on a newly locked revision; Chief prompt explicitly bans sleep/polling and manual contract worker archiving.
  act(s, {
    op: "edit_contract",
    track: "rev-reset",
    fields: {
      goal: "v1",
      boundary: "src/**",
      redLines: [],
      evidence: [{ id: "E1", text: "m1", kind: "measure", noopFails: true }],
    },
  });
  act(s, { op: "lock_contract", track: "rev-reset" });
  const revC = s.contracts.find((c) => c.track === "rev-reset")!;
  revC.attempts = 3;
  act(s, {
    op: "edit_contract",
    track: "rev-reset",
    fields: {
      goal: "v2",
      boundary: "src/**",
      redLines: [],
      evidence: [{ id: "E1", text: "m2", kind: "measure", noopFails: true }],
    },
  });
  act(s, { op: "lock_contract", track: "rev-reset" });
  assert.equal(revC.revision, 2);
  assert.equal(revC.attempts, 0);
  assert.match(instructions(s, s.chief!.agentId), /严禁调用 sleep/);
  assert.match(instructions(s, s.chief!.agentId), /严禁你手动对它们调用 archive_agent/);

  // 3. Incremental changeSize measures startCommit..head instead of cumulative branch diff.
  const gitRoot = mkdtempSync(join(tmpdir(), "ct-inc-size-"));
  t.after(() => rmSync(gitRoot, { recursive: true, force: true }));
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  g(gitRoot, "init", "-q", "-b", "main");
  writeFileSync(join(gitRoot, "base.txt"), "base\n");
  g(gitRoot, "add", ".");
  g(gitRoot, "commit", "-q", "-m", "init");
  const mainSha = g(gitRoot, "rev-parse", "HEAD");
  g(gitRoot, "update-ref", "refs/remotes/origin/main", mainSha);

  const wtMerged = join(gitRoot, "..", "wt-merged-" + Date.now());
  const wtBaseRef = join(gitRoot, "..", "wt-baseref-" + Date.now());
  t.after(() => {
    rmSync(wtMerged, { recursive: true, force: true });
    rmSync(wtBaseRef, { recursive: true, force: true });
  });
  g(gitRoot, "worktree", "add", "-q", "-b", "feat/big", wtMerged, "main");
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(wtMerged, `f${i}.txt`), `line1\nline2\n`);
  }
  g(wtMerged, "add", ".");
  g(wtMerged, "commit", "-q", "-m", "big prior batch");
  const priorHead = g(wtMerged, "rev-parse", "HEAD");
  writeFileSync(join(wtMerged, "small.txt"), "one-liner\n");
  g(wtMerged, "add", ".");
  g(wtMerged, "commit", "-q", "-m", "tiny worker delta");
  const newHead = g(wtMerged, "rev-parse", "HEAD");
  assert.deepEqual(await changeSize(wtMerged, newHead), { files: 7, lines: 13 });
  assert.deepEqual(await changeSize(wtMerged, newHead, priorHead), { files: 1, lines: 1 });

  g(gitRoot, "worktree", "add", "-q", "-b", "feat/baseref", wtBaseRef, "main");
  // Fast-forward main to include wtMerged's commit so wtMerged is merged while wtBaseRef is referenced by a base.
  g(gitRoot, "merge", "--ff-only", "feat/big");
  g(gitRoot, "update-ref", "refs/remotes/origin/main", g(gitRoot, "rev-parse", "HEAD"));

  // 4. Full server integration: interleaved autoLock draft+dispatch, scoped deliverables,
  //    cross-provider auto-review via providers.snapshot, visible auto-review error fallback,
  //    queue-full breaker, peer-unarchived worker re-archive, and merged worktree workspace cleanup.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_700_000_000_000 });
  const home = mkdtempSync(join(tmpdir(), "ct-fixes-srv-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  let snapshotProviders = [
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      models: [{ id: "gpt-6.3-astra", isDefault: true, isSelectable: true }],
    },
    {
      provider: "antigravity",
      status: "ready",
      enabled: true,
      models: [{ id: "gemini-3.1-pro", isDefault: true, isSelectable: true }],
    },
  ];
  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const notifications: { title: string; body?: string; key?: string }[] = [];
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        values: {
          ...cfg,
          reviewerProviderMustDiffer: true,
          // Clashes with codex workers! Auto-review must fall back to antigravity from snapshot.
          reviewerProvider: "codex/gpt-6.3-astra",
        },
      }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
    notifications: {
      send: async (n: { title: string; body?: string; key?: string }) => {
        notifications.push(n);
      },
    },
  } as unknown as PluginServerContext);
  t.after(stop);

  const agentProviders: Record<string, string> = { chief: "codex/gpt-6.3-astra" };
  const agentStatuses: Record<string, string> = { chief: "idle" };
  const archivedAgents = new Set<string>();
  const archivedWorkspaces = new Set<string>();
  const sentToChief: string[] = [];
  let chiefQueueFull = false;
  const wsDirs: Record<string, string> = {
    "wks-main": gitRoot,
    "wks-merged": wtMerged,
    "wks-baseref": wtBaseRef,
  };

  const ctx = {
    paseo: {
      providers: {
        snapshot: async () => ({ entries: snapshotProviders }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              provider: agentProviders[id] ?? "codex/gpt-6.3-astra",
              status: agentStatuses[id] ?? "idle",
              archivedAt: archivedAgents.has(id) ? new Date().toISOString() : null,
              cwd: gitRoot,
            },
          }),
          workspaceId: "wks-main",
          get archivedAt() {
            return archivedAgents.has(id) ? new Date().toISOString() : null;
          },
          archive: async () => {
            archivedAgents.add(id);
            return { archivedAt: new Date().toISOString() };
          },
          send: async (text: string) => {
            if (id === "chief") {
              if (chiefQueueFull) {
                throw Error("Agent chief already has 100 queued messages");
              }
              sentToChief.push(text);
            }
          },
          reload: async () => null,
          timeline: {
            refetch: async () => ({ entries: [] }),
            append: async () => ({ seq: 1, epoch: "e" }),
          },
        }),
      },
      workspaces: {
        create: async ({ title }: { title: string }) => {
          const id = "wks-rev-" + archivedWorkspaces.size;
          return {
            id,
            agents: {
              create: async ({ agentId, config }: { agentId: string; config: { provider: string } }) => {
                agentProviders[agentId] = config.provider;
                return { id: agentId, send: async () => {} };
              },
            },
          };
        },
        archive: async (wid: string) => {
          archivedWorkspaces.add(wid);
        },
        ref: (wid: string) => ({
          refresh: async () => ({
            projectId: "prj-fixes",
            projectRootPath: gitRoot,
            workspaceDirectory: wsDirs[wid] ?? gitRoot,
          }),
          agents: {
            create: async ({ agentId, config }: { agentId: string; config: { provider: string } }) => {
              agentProviders[agentId] = config.provider;
              agentStatuses[agentId] = "running";
              return { id: agentId, send: async () => {} };
            },
          },
        }),
      },
    },
  };

  const rpc = (action: unknown, workspaceId = "wks-main") =>
    handlers.get("tower.control")!(
      { workspaceId, action: actionSchema.parse(action) },
      ctx,
    );

  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({ op: "set_auto_lock", on: true });
  await rpc({ op: "start_contract", requirement: "拆两条小契约并行推进并测试自动审查" });

  const chiefOpen = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "wks-main", agentId: "chief", purpose: "interactive", tools: [] } },
    ctx,
  );
  const invoke = (name: string, agentId: string, workspaceId: string, data: unknown) =>
    chiefOpen.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId } });

  await hooks.get("agent.turn.before")!(
    { agent: { id: "chief", workspaceId: "wks-main" }, turnId: "turn-1" },
    ctx,
  );

  // Draft track-1 (with 4 deliverables -> autoLock reply STILL surfaces oversized hint!) + dispatch sub-worker for E1 only!
  const draft1Res = await invoke("ct_draft_contract", "chief", "wks-main", {
    track: "track-1",
    goal: "实现行情与账本",
    boundary: "src/**",
    redLines: ["不碰实盘"],
    evidence: [
      { id: "E1", text: "交付行情模块", kind: "deliverable" },
      { id: "E2", text: "交付账本模块", kind: "deliverable" },
      { id: "E3", text: "交付恢复模块", kind: "deliverable" },
      { id: "E4", text: "交付配置", kind: "deliverable" },
      { id: "E5", text: "独立核验一致", kind: "measure", noopFails: true },
    ],
  });
  assert.match(draft1Res.text, /💡 提示：该契约包含 5 条交付\/验收项（产出 4 项）/);

  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "track-1",
    workspaceId: "wks-merged",
    provider: "codex/gpt-6.3-astra",
    goal: "仅实现 E1 行情子模块",
    leases: [join(wtMerged, "src/feed")],
    deliverables: ["E1"],
  });

  // Interleaved second draft in the SAME Chief turn succeeds despite dispatch_worker on track-1!
  await invoke("ct_draft_contract", "chief", "wks-main", {
    track: "track-2",
    goal: "实现独立对账",
    boundary: "src/reconcile/**",
    redLines: ["只读"],
    evidence: [
      { id: "E1", text: "交付对账模块", kind: "deliverable" },
      { id: "E2", text: "独立复算零误差", kind: "measure", noopFails: true },
    ],
  });
  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "track-2",
    workspaceId: "wks-baseref",
    provider: "codex/gpt-6.3-astra",
    goal: "完成全部对账模块",
    leases: [join(wtBaseRef, "src/reconcile")],
  });

  // Ending Chief's turn settles contractRequest so later unprompted drafts are rejected.
  await hooks.get("agent.turn.after")!(
    { agent: { id: "chief", workspaceId: "wks-main" }, turnId: "turn-1" },
    ctx,
  );
  await assert.rejects(
    invoke("ct_draft_contract", "chief", "wks-main", {
      track: "track-3",
      goal: "未授权新契约",
      boundary: "src/**",
      redLines: [],
      evidence: [{ id: "E1", text: "ok", kind: "measure", noopFails: true }],
    }),
    /契约流程只由用户发起/,
  );

  // Scoped sub-worker on track-1 closes cleanly as `completed` supplying ONLY E1 (does NOT trigger premature auto-review).
  let board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const w1 = board.workers.find((w) => w.track === "track-1")!;
  await invoke("ct_close_worker", w1.agentId, "wks-merged", {
    workerId: w1.workerId,
    summary: "E1 子模块完成",
    delivered: [{ evidenceId: "E1", where: "src/feed/mod.rs" }],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(board.reviewers.length, 0, "partial deliverable slice escalates to Chief instead of premature review");
  assert.match(sentToChief.at(-1)!, /本单负责子产出：E1/);

  // Full-track worker on track-2 closes as `completed`: auto-review bypasses clashing codex default and picks antigravity!
  const w2 = board.workers.find((w) => w.track === "track-2")!;
  await invoke("ct_close_worker", w2.agentId, "wks-baseref", {
    workerId: w2.workerId,
    summary: "对账模块全部完成",
    delivered: [{ evidenceId: "E1", where: "src/reconcile/mod.rs" }],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(board.reviewers.length, 1);
  assert.equal(board.reviewers[0].provider, "antigravity/gemini-3.1-pro");

  // If NO cross-family provider is available in snapshot, auto-review failure is surfaced explicitly to Chief!
  snapshotProviders = [snapshotProviders[0]]; // only codex left
  // Mark existing reviewer dead so another worker close on track-2 attempts auto-review again.
  await invoke("ct_manage_base", "chief", "wks-main", {
    action: "set",
    baseId: "keep-wt-baseref",
    title: "指向 wtBaseRef 的共享基座",
    location: join(wtBaseRef, "fixtures"),
    usage: "保护该 worktree 不被自动归档",
  });
  await rpc({ op: "archive_contract", track: "track-1" });
  await rpc({ op: "start_contract", requirement: "单模型下测试自动送审报错可见性" });
  await invoke("ct_draft_contract", "chief", "wks-main", {
    track: "track-no-cross",
    goal: "测试无异源模型",
    boundary: "src/nocross/**",
    redLines: [],
    evidence: [
      { id: "E1", text: "交付代码", kind: "deliverable" },
      { id: "E2", text: "核验通过", kind: "measure", noopFails: true },
    ],
  });
  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "track-no-cross",
    workspaceId: "wks-baseref",
    provider: "codex/gpt-6.3-astra",
    goal: "在 worktree 交付",
    leases: [join(wtBaseRef, "src/nocross2")],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const wNoCrossWt = board.workers.find(
    (w) => w.track === "track-no-cross" && w.status === "active",
  )!;
  await invoke("ct_close_worker", wNoCrossWt.agentId, "wks-baseref", {
    workerId: wNoCrossWt.workerId,
    summary: "完成但无异源审查模型",
    delivered: [{ evidenceId: "E1", where: "src/nocross2/mod.rs" }],
  });
  assert.match(sentToChief.at(-1)!, /⚠️ 自动送审未能启动[\s\S]*同一模型来源/);

  // Queue-full circuit breaker: if Chief has 100 queued messages, closeNoticePending is dropped cleanly with 1 user alert.
  chiefQueueFull = true;
  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "track-no-cross",
    workspaceId: "wks-baseref",
    provider: "codex/gpt-6.3-astra",
    goal: "队列已满时收工",
    leases: [join(wtBaseRef, "src/qfull")],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const wQFull = board.workers.find(
    (w) => w.track === "track-no-cross" && w.status === "active",
  )!;
  await invoke("ct_close_worker", wQFull.agentId, "wks-baseref", {
    workerId: wQFull.workerId,
    summary: "队列满收工",
    outcome: "partial",
    reason: "仅做阶段验证不触发送审",
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(
    board.workers.find((w) => w.workerId === wQFull.workerId)?.closeNoticePending,
    undefined,
  );
  assert.ok(notifications.some((n) => /消息队列已满/.test(n.title)));
  chiefQueueFull = false;

  // Periodic scan:
  // - Archives w1 (on archived track-1), then if a peer message unarchives w1, re-archives w1 on tick % 4 == 0!
  // - Auto-archives `wks-merged` (clean, all workers closed & archived, merged/archived track),
  //   while NEVER archiving `wks-baseref` (referenced by active base `keep-wt-baseref`).
  agentStatuses[w1.agentId] = "closed";
  const flush = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
  };
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30_000);
    await flush();
  }
  assert.ok(archivedAgents.has(w1.agentId), "w1 archived initially");
  assert.ok(archivedWorkspaces.has("wks-merged"), "merged/archived clean worktree workspace auto-archived");
  assert.ok(!archivedWorkspaces.has("wks-baseref"), "worktree referenced by active base preserved");

  // Simulate peer `send_agent_prompt` unarchiving w1 after agentArchived was already true!
  archivedAgents.delete(w1.agentId);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30_000);
    await flush();
  }
  assert.ok(archivedAgents.has(w1.agentId), "peer-unarchived closed worker self-heals back to archived");
});

test("overnight follow-ups: opencode/pi filtering, RPC verdict seat linking & self-heal, sub-deliverable fission guardrail, integrated/aged-out worktree reclamation, per-track worktree cap, and main-chat denoising", async (t) => {
  // 1. Provider capability helpers & pure governance checks
  assert.equal(isUnsupportedReviewerProvider("opencode/logits/kimi-k3.1"), true);
  assert.equal(isUnsupportedReviewerProvider("pi/default"), true);
  assert.equal(isUnsupportedReviewerProvider("antigravity/gemini-3.1-pro"), false);
  assert.equal(isUnsupportedReviewerProvider("codex/gpt-6.3-astra"), false);

  const ranked = rankToolCapableProviders([
    { provider: "opencode", modes: [{ id: "build" }] },
    { provider: "pi", modes: [] },
    { provider: "custom-llm", modes: [] },
    { provider: "codex", modes: [{ id: "full-access" }] },
    { provider: "antigravity", modes: [{ id: "full-access" }] },
  ]);
  assert.deepEqual(
    ranked.map((r) => r.provider),
    ["antigravity", "codex", "custom-llm"],
  );

  // Pure scoped sub-worker fission guardrail + reset across review / resume / lock + RPC verdict seat linking
  const s = chief();
  const cappedCfg = configSchema.parse({ maxScopedWorkersBeforeReview: 3, archiveOnPass: false });
  assert.match(instructions(s, s.chief!.agentId), /对用户回复压到 1~2 句极简进度/);
  act(s, {
    op: "edit_contract",
    track: "fission",
    fields: {
      goal: "防止微工单无限裂变",
      boundary: "src/**",
      redLines: [],
      evidence: [
        { id: "E1", text: "交付模块 A", kind: "deliverable" },
        { id: "E2", text: "交付模块 B", kind: "deliverable" },
        { id: "E3", text: "独立核验通过", kind: "measure", noopFails: true },
      ],
    },
  });
  act(s, { op: "lock_contract", track: "fission" });
  for (let i = 1; i <= 3; i++) {
    apply(
      s,
      {
        op: "register_worker",
        data: {
          agentId: `sub-${i}`,
          track: "fission",
          goal: `子切片 ${i}`,
          worktree: `/wt/${i}`,
          leases: [`src/m${i}`],
        },
      },
      cappedCfg,
      { assignedDeliverables: ["E1"] },
    );
    const wid = s.workers.at(-1)!.workerId;
    apply(
      s,
      {
        op: "close_worker",
        data: {
          workerId: wid,
          summary: "slice ok",
          delivered: [{ evidenceId: "E1", where: `src/m${i}/mod.rs` }],
        },
      },
      cappedCfg,
    );
  }
  assert.equal(scopedWorkersSinceLastReview(s, "fission"), 3);
  assert.throws(
    () =>
      apply(
        s,
        {
          op: "register_worker",
          data: {
            agentId: "sub-4",
            track: "fission",
            goal: "第 4 个碎片子工单",
            worktree: "/wt/4",
            leases: ["src/m4"],
          },
        },
        cappedCfg,
        { assignedDeliverables: ["E1"] },
      ),
    /防裂变收敛护栏/,
  );
  // Whole-track integration worker (without partial deliverables) is still allowed when partial fission hits the cap!
  apply(
    s,
    {
      op: "register_worker",
      data: {
        agentId: "whole-1",
        track: "fission",
        goal: "整轨收拢集成",
        worktree: "/wt/int",
        leases: ["src/int"],
      },
    },
    cappedCfg,
  );
  apply(
    s,
    {
      op: "close_worker",
      data: {
        workerId: s.workers.at(-1)!.workerId,
        summary: "all integrated",
        delivered: [
          { evidenceId: "E1", where: "src/m1" },
          { evidenceId: "E2", where: "src/m2" },
        ],
      },
    },
    cappedCfg,
  );
  // Registering an independent reviewer resets the scoped sub-worker budget even within the same millisecond!
  apply(
    s,
    {
      op: "register_reviewer",
      reviewer: {
        agentId: "rev-rpc",
        track: "fission",
        provider: "antigravity/gemini-3.1-pro",
        commit: "46d49e8c24a720a676f688ebdf7076c27617f13f",
        noteLength: 0,
        worktree: "/reviews/rev-rpc",
        workspaceId: "wks-rev-rpc",
      },
    },
    cappedCfg,
  );
  assert.equal(scopedWorkersSinceLastReview(s, "fission"), 0);

  // Direct RPC verdict (`callerAgentId` absent) matching the open reviewer seat links `seat.verdictId` & inherits reviewer identity!
  apply(
    s,
    {
      op: "submit_verdict",
      data: {
        track: "fission",
        commit: "46d49e8c24a7",
        worktree: "/reviews/rev-rpc",
        note: "submitted via direct tower.control RPC by rev-rpc",
        criteria: [{ evidenceId: "E3", result: "fail", measured: "mismatch", baseline: "none" }],
        redLinesBroken: [],
        findings: [],
        summary: "RPC fallback verdict",
      },
    },
    cappedCfg,
  );
  const rpcSeat = s.reviewers.find((r) => r.agentId === "rev-rpc")!;
  const rpcVerdict = s.verdicts.at(-1)!;
  assert.equal(rpcSeat.verdictId, rpcVerdict.verdictId);
  assert.equal(rpcVerdict.reviewerAgentId, "rev-rpc");
  assert.equal(rpcVerdict.reviewerProvider, "antigravity/gemini-3.1-pro");

  // 2. Git branch integration check (`isWorktreeIntegrated`) across non-main integration branches
  const gitRoot = mkdtempSync(join(tmpdir(), "ct-wt-int-"));
  const wtIntegrated = mkdtempSync(join(tmpdir(), "ct-wt-sub-"));
  const wtAged = mkdtempSync(join(tmpdir(), "ct-wt-aged-"));
  const wtFresh = mkdtempSync(join(tmpdir(), "ct-wt-fresh-"));
  const wtLeaf = mkdtempSync(join(tmpdir(), "ct-wt-leaf-"));
  const wtDirty = mkdtempSync(join(tmpdir(), "ct-wt-dirty-"));
  rmSync(wtIntegrated, { recursive: true, force: true });
  rmSync(wtAged, { recursive: true, force: true });
  rmSync(wtFresh, { recursive: true, force: true });
  rmSync(wtLeaf, { recursive: true, force: true });
  rmSync(wtDirty, { recursive: true, force: true });
  t.after(() => {
    for (const dir of [gitRoot, wtIntegrated, wtAged, wtFresh, wtLeaf, wtDirty]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  g(gitRoot, "init", "-q", "-b", "main");
  writeFileSync(join(gitRoot, "base.txt"), "v0\n");
  g(gitRoot, "add", ".");
  g(gitRoot, "commit", "-q", "-m", "base");
  g(gitRoot, "update-ref", "refs/remotes/origin/main", g(gitRoot, "rev-parse", "HEAD"));

  g(gitRoot, "worktree", "add", "-q", "-b", "feat/sub-int", wtIntegrated, "main");
  writeFileSync(join(wtIntegrated, "sub.txt"), "sub-work\n");
  g(wtIntegrated, "add", ".");
  g(wtIntegrated, "commit", "-q", "-m", "sub commit");
  const subHead = g(wtIntegrated, "rev-parse", "HEAD");

  g(gitRoot, "worktree", "add", "-q", "-b", "feat/aged-sub", wtAged, "feat/sub-int");
  writeFileSync(join(wtAged, "aged.txt"), "aged-work\n");
  g(wtAged, "add", ".");
  g(wtAged, "commit", "-q", "-m", "aged commit");

  // Create intermediate integration branch `feat/desk-integration` advancing beyond both sub branches (while `origin/main` stays at v0!)
  g(gitRoot, "branch", "feat/desk-integration", "feat/aged-sub");

  g(gitRoot, "worktree", "add", "-q", "-b", "feat/fresh-idle", wtFresh, "main");

  g(gitRoot, "worktree", "add", "-q", "-b", "feat/unmerged-leaf", wtLeaf, "main");
  writeFileSync(join(wtLeaf, "leaf.txt"), "unique unmerged work\n");
  g(wtLeaf, "add", ".");
  g(wtLeaf, "commit", "-q", "-m", "unique leaf commit");

  g(gitRoot, "worktree", "add", "-q", "-b", "feat/dirty-sub", wtDirty, "feat/sub-int");
  writeFileSync(join(wtDirty, "uncommitted.txt"), "dirty\n");

  assert.equal(await isCommitMerged(gitRoot, subHead), false, "not yet merged into origin/main");
  assert.equal(
    await isWorktreeIntegrated(gitRoot, wtIntegrated, subHead),
    true,
    "reachable from feat/desk-integration -> safe to reclaim",
  );
  assert.equal(await isWorktreeIntegrated(gitRoot, wtAged), true);
  assert.equal(
    await isWorktreeIntegrated(gitRoot, wtLeaf),
    false,
    "unique unmerged leaf commit must NOT be treated as integrated",
  );

  // 3. Full server integration: provider filtering, per-track worktree cap, scoped fission warnings/cap,
  //    denoised close notifications, orphan review seat self-healing, and integrated/aged-out worktree cleanup.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_700_000_000_000 });
  const home = mkdtempSync(join(tmpdir(), "ct-followup-srv-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  // Exact live host provider order where opencode & pi appear before antigravity!
  const snapshotProviders = [
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      modes: [{ id: "full-access", label: "Full Access" }],
      models: [{ id: "gpt-6.3-astra", isDefault: true, isSelectable: true }],
    },
    {
      provider: "opencode",
      status: "ready",
      enabled: true,
      modes: [{ id: "build", label: "Build" }],
      models: [{ id: "logits/moonshotai/kimi-k3.1-pro", isDefault: true, isSelectable: true }],
    },
    {
      provider: "pi",
      status: "ready",
      enabled: true,
      modes: [],
      models: [{ id: "pi-fast", isDefault: true, isSelectable: true }],
    },
    {
      provider: "antigravity",
      status: "ready",
      enabled: true,
      modes: [{ id: "full-access", label: "Full Access" }],
      models: [{ id: "gemini-3.1-pro", isDefault: true, isSelectable: true }],
    },
  ];

  const hooks = new Map<string, Function>(),
    handlers = new Map<string, Function>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        values: {
          ...cfg,
          reviewerProviderMustDiffer: true,
          reviewerProvider: "codex/gpt-6.3-astra",
          maxScopedWorkersBeforeReview: 3,
          maxOpenWorktreesPerTrack: 2,
        },
      }),
    }),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
    handle: (contract: { name: string }, fn: Function) =>
      handlers.set(contract.name, fn),
    notifications: { send: async () => ({}) },
  } as unknown as PluginServerContext);
  t.after(stop);

  const agentProviders: Record<string, string> = { chief: "codex/gpt-6.3-astra" };
  const agentStatuses: Record<string, string> = { chief: "idle" };
  const agentWorkspaces: Record<string, string> = { chief: "wks-main" };
  const archivedAgents = new Set<string>();
  const archivedWorkspaces = new Set<string>();
  const sentToChief: string[] = [];
  const wsDirs: Record<string, string> = {
    "wks-main": gitRoot,
    "wks-int": wtIntegrated,
    "wks-aged": wtAged,
    "wks-fresh": wtFresh,
    "wks-leaf": wtLeaf,
    "wks-dirty": wtDirty,
  };
  const nowStartMs = Date.now();

  const ctx = {
    paseo: {
      providers: {
        snapshot: async () => ({ entries: snapshotProviders }),
      },
      agents: {
        list: async () => ({
          requestId: "req-ag",
          entries: Object.keys(agentStatuses)
            .filter((id) => !archivedAgents.has(id) && agentStatuses[id] === "running")
            .map((id) => ({
              agent: {
                id,
                workspaceId: agentWorkspaces[id] ?? "wks-main",
                status: agentStatuses[id],
                archivedAt: null,
              },
            })),
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        }),
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: agentProviders[id] ?? "codex/gpt-6.3-astra",
              status: agentStatuses[id] ?? "idle",
              archivedAt: archivedAgents.has(id) ? new Date().toISOString() : null,
              cwd: wsDirs[agentWorkspaces[id] ?? "wks-main"] ?? gitRoot,
            },
          }),
          workspaceId: agentWorkspaces[id] ?? "wks-main",
          get archivedAt() {
            return archivedAgents.has(id) ? new Date().toISOString() : null;
          },
          archive: async () => {
            archivedAgents.add(id);
            return { archivedAt: new Date().toISOString() };
          },
          send: async (text: string) => {
            if (id === "chief") sentToChief.push(text);
          },
          reload: async () => null,
          timeline: {
            refetch: async () => ({ entries: [] }),
            append: async () => ({ seq: 1, epoch: "e" }),
          },
        }),
      },
      workspaces: {
        list: async () => ({
          requestId: "req-ws",
          entries: [
            {
              id: "wks-main",
              projectId: "prj-followup",
              projectRootPath: gitRoot,
              workspaceDirectory: gitRoot,
              workspaceKind: "local_checkout",
              status: "done",
              activityAt: new Date(nowStartMs - 3600_000).toISOString(),
            },
            {
              id: "wks-aged",
              projectId: "prj-followup",
              projectRootPath: gitRoot,
              workspaceDirectory: wtAged,
              workspaceKind: "worktree",
              status: "done",
              // Aged out > 1 hour ago, zero active agents, merged into feat/desk-integration -> reclaim!
              activityAt: new Date(nowStartMs - 3600_000).toISOString(),
            },
            {
              id: "wks-fresh",
              projectId: "prj-followup",
              projectRootPath: gitRoot,
              workspaceDirectory: wtFresh,
              workspaceKind: "worktree",
              status: "done",
              // Created right now (< 10m grace window) -> must NOT race Chief's next dispatch!
              activityAt: new Date(Date.now()).toISOString(),
            },
          ].filter((w) => !archivedWorkspaces.has(w.id)),
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        }),
        create: async ({ source }: { source?: { path?: string } }) => {
          const id = "wks-rev-" + Object.keys(wsDirs).length + "-" + archivedWorkspaces.size;
          if (source?.path) wsDirs[id] = source.path;
          return {
            id,
            agents: {
              create: async ({ agentId, config }: { agentId: string; config: { provider: string } }) => {
                agentProviders[agentId] = config.provider;
                agentStatuses[agentId] = "running";
                agentWorkspaces[agentId] = id;
                return { id: agentId, send: async () => {} };
              },
            },
          };
        },
        archive: async (wid: string) => {
          archivedWorkspaces.add(wid);
          return { requestId: "r", workspaceId: wid, archivedAt: new Date().toISOString(), error: null };
        },
        ref: (wid: string) => ({
          refresh: async () =>
            archivedWorkspaces.has(wid)
              ? null
              : {
                  id: wid,
                  projectId: "prj-followup",
                  projectRootPath: gitRoot,
                  workspaceDirectory: wsDirs[wid] ?? gitRoot,
                  archivingAt: null,
                },
          agents: {
            create: async ({ agentId, config }: { agentId: string; config: { provider: string } }) => {
              agentProviders[agentId] = config.provider;
              agentStatuses[agentId] = "running";
              agentWorkspaces[agentId] = wid;
              return { id: agentId, send: async () => {} };
            },
          },
        }),
      },
    },
  };

  const rpc = (action: unknown, workspaceId = "wks-main") =>
    handlers.get("tower.control")!(
      { workspaceId, action: actionSchema.parse(action) },
      ctx,
    );

  await rpc({ op: "crown", agentId: "chief", label: "Chief" });
  await rpc({ op: "set_auto_lock", on: true });

  // Advisor selection skips `opencode` and `pi` and chooses `antigravity/gemini-3.1-pro`!
  const advRes = (await rpc({ op: "open_advisor", preset: "audit" })) as { agentId: string };
  assert.equal(agentProviders[advRes.agentId], "antigravity/gemini-3.1-pro");

  const chiefOpen = await hooks.get("agent.open.before")!(
    { request: { workspaceId: "wks-main", agentId: "chief", purpose: "interactive", tools: [] } },
    ctx,
  );
  const invoke = (name: string, agentId: string, workspaceId: string, data: unknown) =>
    chiefOpen.tools
      .find((tool: { name: string }) => tool.name === name)
      .execute(data, { ...ctx, agent: { id: agentId, workspaceId } });

  await rpc({ op: "start_contract", requirement: "验证防裂变、Worktree 上限与 Provider 过滤" });
  await hooks.get("agent.turn.before")!(
    { agent: { id: "chief", workspaceId: "wks-main" }, turnId: "t-fu-1" },
    ctx,
  );
  await invoke("ct_draft_contract", "chief", "wks-main", {
    track: "stg-track",
    goal: "交付执行与对账",
    boundary: "src/**",
    redLines: ["不碰生产"],
    evidence: [
      { id: "E1", text: "交付执行器", kind: "deliverable" },
      { id: "E2", text: "交付账本", kind: "deliverable" },
      { id: "E3", text: "独立复算一致", kind: "measure", noopFails: true },
    ],
  });
  await hooks.get("agent.turn.after")!(
    { agent: { id: "chief", workspaceId: "wks-main" }, turnId: "t-fu-1" },
    ctx,
  );

  // Explicit `ct_request_review` to `opencode` or `pi` is rejected with an actionable error!
  await assert.rejects(
    invoke("ct_request_review", "chief", "wks-main", {
      track: "stg-track",
      commit: subHead,
      provider: "opencode/logits/moonshotai/kimi-k3.1-pro",
    }),
    /暂不支持注入总控台的 ct_submit_verdict/,
  );

  // Sub-worker 1 on `wks-int` (`deliverables: ["E1"]`)
  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "stg-track",
    workspaceId: "wks-int",
    provider: "codex/gpt-6.3-astra",
    goal: "子切片 1",
    leases: [join(wtIntegrated, "src/exec")],
    deliverables: ["E1"],
  });
  let board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const sw1 = board.workers.at(-1)!;
  agentStatuses[sw1.agentId] = "closed";
  await invoke("ct_close_worker", sw1.agentId, "wks-int", {
    workerId: sw1.workerId,
    summary: "子切片 1 完成",
    delivered: [{ evidenceId: "E1", where: "src/exec/mod.rs" }],
  });
  assert.match(sentToChief.at(-1)!, /💬 主对话降噪提示/);

  // Sub-worker 2 on `wks-leaf` (`deliverables: ["E1"]`) -> hits soft warning threshold (2/3)!
  const disp2 = await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "stg-track",
    workspaceId: "wks-leaf",
    provider: "codex/gpt-6.3-astra",
    goal: "子切片 2",
    leases: [join(wtLeaf, "src/exec2")],
    deliverables: ["E1"],
  });
  assert.match(disp2.text, /⚠️ 子工单收敛提醒[\s\S]*2\/3/);
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const sw2 = board.workers.at(-1)!;
  agentStatuses[sw2.agentId] = "closed";
  await invoke("ct_close_worker", sw2.agentId, "wks-leaf", {
    workerId: sw2.workerId,
    summary: "子切片 2 完成",
    delivered: [{ evidenceId: "E1", where: "src/exec2/mod.rs" }],
  });
  assert.match(sentToChief.at(-1)!, /⚠️ 子工单收敛提醒[\s\S]*2\/3/);

  // Attempting to open a 3rd dedicated worktree `wks-dirty` on `stg-track` hits `maxOpenWorktreesPerTrack: 2`!
  await assert.rejects(
    invoke("ct_dispatch_worker", "chief", "wks-main", {
      track: "stg-track",
      workspaceId: "wks-dirty",
      provider: "codex/gpt-6.3-astra",
      goal: "滥建第 3 个一次性 worktree",
      leases: [join(wtDirty, "src/dirty")],
      deliverables: ["E2"],
    }),
    /未归档的独立 Worktree 工作区（上限 2 个）[\s\S]*wks-int/,
  );

  // Reusing existing `wks-int` for sub-worker 3 (`deliverables: ["E2"]`) succeeds (3/3)!
  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "stg-track",
    workspaceId: "wks-int",
    provider: "codex/gpt-6.3-astra",
    goal: "复用 wks-int 完成子切片 3",
    leases: [join(wtIntegrated, "src/ledger")],
    deliverables: ["E2"],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const sw3 = board.workers.at(-1)!;
  agentStatuses[sw3.agentId] = "closed";
  await invoke("ct_close_worker", sw3.agentId, "wks-int", {
    workerId: sw3.workerId,
    summary: "子切片 3 完成",
    delivered: [{ evidenceId: "E2", where: "src/ledger/mod.rs" }],
  });

  // 4th partial-slice worker on `stg-track` without review is blocked by fission guardrail!
  await assert.rejects(
    invoke("ct_dispatch_worker", "chief", "wks-main", {
      track: "stg-track",
      workspaceId: "wks-int",
      provider: "codex/gpt-6.3-astra",
      goal: "继续拆第 4 个碎片子工单",
      leases: [join(wtIntegrated, "src/more")],
      deliverables: ["E2"],
    }),
    /防裂变收敛护栏/,
  );

  // Whole-track integration worker on `wks-main` succeeds, and on close auto-review skips `codex`, `opencode`, `pi` -> picks `antigravity`!
  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "stg-track",
    workspaceId: "wks-main",
    provider: "codex/gpt-6.3-astra",
    goal: "整轨收拢送审",
    leases: ["src/all"],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const wholeW = board.workers.at(-1)!;
  // Wait: `wks-main` is project root so `worktreeDelivery` is null unless worker ran in a worktree; reuse `wks-int` for whole-track delivery!
  agentStatuses[wholeW.agentId] = "closed";
  await invoke("ct_close_worker", wholeW.agentId, "wks-main", {
    workerId: wholeW.workerId,
    summary: "主目录核对",
    outcome: "partial",
    reason: "切换到集成 worktree 提交整轨交付物",
  });

  await invoke("ct_dispatch_worker", "chief", "wks-main", {
    track: "stg-track",
    workspaceId: "wks-int",
    provider: "codex/gpt-6.3-astra",
    goal: "在 wks-int 完成整轨集成提交",
    leases: [join(wtIntegrated, "src/all")],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const wholeWt = board.workers.at(-1)!;
  agentStatuses[wholeWt.agentId] = "closed";
  await invoke("ct_close_worker", wholeWt.agentId, "wks-int", {
    workerId: wholeWt.workerId,
    summary: "整轨全部产出已就绪",
    delivered: [
      { evidenceId: "E1", where: "src/exec/mod.rs" },
      { evidenceId: "E2", where: "src/ledger/mod.rs" },
    ],
  });
  board = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  assert.equal(board.reviewers.length, 1);
  assert.equal(
    board.reviewers[0].provider,
    "antigravity/gemini-3.1-pro",
    "auto-review must skip opencode & pi and pick antigravity",
  );
  // Settle the antigravity reviewer with a FAIL verdict (without triggering auto-fix: set active or close), or check orphan seat self-heal!
  // Let's also inject a pre-existing unlinked legacy `opencode` reviewer seat + matching verdict (like `debdcbcd`) to verify `scan()` self-heal!
  const orphanCheckoutDir = join(
    home,
    "plugin-data",
    "paseo-control-tower-reviews",
    "orphan-opencode-rev",
  );
  await reviewCheckout(gitRoot, subHead, orphanCheckoutDir);
  agentProviders["orphan-opencode-rev"] = "opencode/logits/kimi";
  agentStatuses["orphan-opencode-rev"] = "closed";
  agentWorkspaces["orphan-opencode-rev"] = "wks-orphan-rev";

  // Settle active antigravity reviewer seat so `wks-int` has no active reviewer blocking it, and inject legacy orphan seat+verdict into store
  const storeDir = join(home, "plugin-data", "paseo-control-tower");
  const testStore = new Store(storeDir);
  const oldIso = new Date(Date.now() - 20 * 60_000).toISOString();
  testStore.update("project:prj-followup", (st) => {
    // Mark current antigravity reviewer closed/settled so wks-int is free to archive once all its workers archive
    for (const r of st.reviewers) {
      r.verdictId = "v-settled";
      r.worktree = null;
      r.tidied = true;
    }
    // Mark wholeWt past 24h reuse window (or superseded) so all workers on wks-int archive immediately
    for (const w of st.workers) {
      w.startedAtUtc = new Date(Date.now() - 25 * 3600_000).toISOString();
      w.endedAtUtc = new Date(Date.now() - 25 * 3600_000).toISOString();
    }
    st.reviewers.push({
      agentId: "orphan-opencode-rev",
      track: "stg-track",
      revision: 1,
      provider: "opencode/logits/kimi",
      commit: subHead,
      noteLength: 0,
      createdAtUtc: oldIso,
      verdictId: null,
      worktree: orphanCheckoutDir,
      workspaceId: "wks-orphan-rev",
      tidied: false,
      previousVerdictId: null,
      round: 1,
    });
    st.verdicts.push(
      verdictSchema.parse({
        verdictId: "v-orphan-rpc",
        track: "stg-track",
        revision: 1,
        attempt: 1,
        reviewerAgentId: null,
        reviewerProvider: null,
        subject: {
          commit: subHead,
          worktree: orphanCheckoutDir,
          note: "actual session orphan-opencode-rev via direct RPC",
        },
        criteria: [{ evidenceId: "E3", result: "fail", measured: "x", baseline: "y" }],
        overall: "FAIL",
        reasons: ["E3 fail"],
        submittedAtUtc: oldIso,
      }),
    );
  });

  const sentBeforeScan = sentToChief.length;
  const flush = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
  };
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(30_000);
    await flush();
  }

  const afterScan = ((await rpc({ op: "get_status", data: {} })) as { state: State }).state;
  const healedSeat = afterScan.reviewers.find((r) => r.agentId === "orphan-opencode-rev")!;
  assert.equal(healedSeat.verdictId, "v-orphan-rpc", "unlinked RPC verdict self-heals onto matching open seat");
  assert.equal(healedSeat.tidied, true, "unsupported opencode review checkout tidied after 10m without waiting 24h");
  assert.equal(existsSync(orphanCheckoutDir), false, "orphan review checkout removed from disk");
  assert.ok(archivedWorkspaces.has("wks-orphan-rev"), "orphan review workspace archived");
  assert.ok(
    !sentToChief.slice(sentBeforeScan).some((m) => /独立审查者异常结束/.test(m)),
    "reconciled RPC reviewer seat must NOT emit false dead-reviewer alert",
  );

  // Integrated & aged-out worktrees reclaimed; fresh (<10m), unmerged leaf, and dirty worktrees preserved!
  assert.ok(
    archivedWorkspaces.has("wks-int"),
    "clean worktree integrated into feat/desk-integration auto-archived while contract is still open",
  );
  assert.ok(
    archivedWorkspaces.has("wks-aged"),
    "aged-out project worktree (>10m idle, integrated into another branch) auto-archived via workspaces.list",
  );
  assert.ok(!archivedWorkspaces.has("wks-fresh"), "freshly created (<10m) idle worktree protected from race");
  assert.ok(!archivedWorkspaces.has("wks-leaf"), "worktree holding unique unmerged leaf commit preserved");
  assert.ok(!archivedWorkspaces.has("wks-dirty"), "worktree with uncommitted files preserved");
});
