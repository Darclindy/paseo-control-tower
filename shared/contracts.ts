import {
  defineRpc,
  defineSettings,
  defineSubscription,
} from "@getpaseo/plugin";
import { z } from "zod";

const str = z.string().trim().min(1);
const num = z.number().int().positive();
export const patterns = z.array(
  str.max(256).refine((v) => {
    try {
      new RegExp(v);
      return true;
    } catch {
      return false;
    }
  }, "无效正则"),
);
export const paths = z.array(
  str.refine(
    (v) => !/[:\\]|^\/|(^|\/)\.\.(\/|$)/.test(v),
    "使用工作区相对路径及 /",
  ),
);
const thresholds = {
  maxAgeHours: num.default(24),
  warnTurns: num.default(30),
  hardTurns: num.default(50),
  maxCompacts: num.default(2),
};
export const configSchema = z
  .object({
    ...thresholds,
    chiefPreferences: z.string().trim().max(4000).default(""),
    auditPaths: paths.default([]),
    deniedCommandPatterns: patterns.default([]),
    autoRename: z.boolean().default(false),
    autoPin: z.boolean().default(true),
    notifyChief: z.boolean().default(false),
    // Governance: who may define success, who may declare it, and repo hygiene.
    requireContract: z.boolean().default(false),
    reviewerProviderMustDiffer: z.boolean().default(true),
    failStreakHalt: num.default(3),
    autoSyncMain: z.boolean().default(true),
    forceRemoteBase: z.boolean().default(true),
    // provider or provider/model used for reviewers the plugin dispatches.
    reviewerProvider: z.string().trim().default(""),
    // "" = pick the provider's no-prompt mode, so a review never waits on the user.
    reviewerModeId: z.string().trim().default(""),
  })
  .refine((v) => v.warnTurns <= v.hardTurns, "warnTurns 超过 hardTurns");
export type Config = z.infer<typeof configSchema>;
export const settings = defineSettings({
  id: "governance",
  scope: "host",
  version: 1,
  schema: configSchema,
});
const workerFields = {
  agentId: str,
  track: str,
  goal: str,
  worktree: str,
  leases: z.array(str).min(1),
};
const hypothesis = z.object({
  track: str,
  key: str,
  claim: str,
  killCriteria: str,
});

// ---- Intent contract: owned by the user, read-only for every agent. ----
export const tierSchema = z.enum(["low", "mid", "high"]);
export type Tier = z.infer<typeof tierSchema>;
const evidenceItem = z.object({
  id: str,
  text: str,
  // True when doing nothing (the current baseline) must NOT satisfy this item.
  noopFails: z.boolean().default(false),
});
export const contractFieldsSchema = z.object({
  goal: z.string().trim().default(""),
  boundary: z.string().trim().default(""),
  evidence: z.array(evidenceItem).default([]),
  redLines: z.array(str).default([]),
  tier: tierSchema.default("mid"),
});
export type ContractFields = z.infer<typeof contractFieldsSchema>;
const contractFieldsInput = z.object({
  goal: z.string().trim().max(2000),
  boundary: z.string().trim().max(2000),
  evidence: z
    .array(
      z.object({
        id: str.optional(),
        text: str.max(1000),
        noopFails: z.boolean().optional(),
      }),
    )
    .max(20),
  redLines: z.array(str.max(500)).max(20).default([]),
  tier: tierSchema.default("mid"),
});
export const contractSchema = z.object({
  track: str,
  draft: contractFieldsSchema.nullable().default(null),
  draftBy: z.string().nullable().default(null),
  draftNote: z.string().default(""),
  locked: contractFieldsSchema.nullable().default(null),
  revision: z.number().int().nonnegative().default(0),
  lockedAtUtc: z.string().nullable().default(null),
  // The current revision was locked after a failed verdict on the previous one.
  postFailRevision: z.boolean().default(false),
  attempts: z.number().int().nonnegative().default(0),
  failStreak: z.number().int().nonnegative().default(0),
  halted: z.boolean().default(false),
  history: z
    .array(
      z.object({
        revision: z.number().int(),
        lockedAtUtc: z.string().nullable(),
        replacedAtUtc: z.string(),
        afterFail: z.boolean(),
        reason: z.string().default(""),
        fields: contractFieldsSchema,
      }),
    )
    .default([]),
});
export type Contract = z.infer<typeof contractSchema>;

// Every finding must say which contract clause it threatens and who reaches it.
export const threatSchema = z.enum([
  "goal",
  "claim",
  "boundary",
  "redline",
  "none",
]);
export type Threat = z.infer<typeof threatSchema>;
const verdictFindingInput = z.object({
  title: str,
  detail: z.string().default(""),
  suggestion: z.string().default(""),
  threatens: threatSchema.default("none"),
  reach: z.string().trim().default(""),
});
export const verdictOverallSchema = z.enum(["PASS", "FAIL", "INCOMPLETE"]);
/** Identifies one exact draft text, so "make it effective" can only apply to the text that was shown. */
export function draftStamp(f: unknown) {
  const text = JSON.stringify(f);
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36) + "-" + text.length.toString(36);
}
export const draftCardSchema = z.object({
  workspaceId: z.string(),
  track: z.string(),
  fields: contractFieldsSchema,
  previous: contractFieldsSchema.nullable(),
  revision: z.number(),
  note: z.string(),
  stamp: z.string(),
});
export type DraftCard = z.infer<typeof draftCardSchema>;

export const verdictSchema = z.object({
  verdictId: str,
  track: str,
  revision: z.number().int(),
  attempt: z.number().int(),
  kind: z.enum(["acceptance", "challenge"]),
  reviewerAgentId: z.string().nullable(),
  reviewerProvider: z.string().nullable(),
  subject: z.object({
    commit: z.string().nullable().default(null),
    worktree: z.string().nullable().default(null),
    note: z.string().default(""),
  }),
  criteria: z.array(
    z.object({
      evidenceId: str,
      text: z.string().default(""),
      noopFails: z.boolean().default(false),
      result: z.enum(["pass", "fail", "not_tested"]),
      measured: z.string().default(""),
      baseline: z.string().default(""),
    }),
  ),
  redLinesBroken: z.array(z.string()).default([]),
  findings: z
    .array(verdictFindingInput.extend({ blocking: z.boolean() }))
    .default([]),
  summary: z.string().default(""),
  overall: verdictOverallSchema,
  reasons: z.array(z.string()).default([]),
  postFailRevision: z.boolean().default(false),
  submittedAtUtc: str,
});
export type Verdict = z.infer<typeof verdictSchema>;

export const repoSchema = z.object({
  checkedAtUtc: str,
  branch: z.string().default(""),
  defaultBranch: z.string().default(""),
  behind: z.number().int().nonnegative().default(0),
  ahead: z.number().int().nonnegative().default(0),
  dirty: z.number().int().nonnegative().default(0),
  lastSyncAtUtc: z.string().nullable().default(null),
  lastSyncResult: z.string().default(""),
  error: z.string().nullable().default(null),
});
export type RepoState = z.infer<typeof repoSchema>;
const alertFields = {
  severity: z.enum(["warning", "critical"]),
  source: str,
  summary: str,
};
// "proposed": written by the Chief, not binding until the user confirms it.
export const decisionStatusSchema = z.enum(["active", "superseded", "proposed"]);
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

const decisionInputSchema = z.object({
  decisionId: str.optional(),
  track: z.string().trim().default("global"),
  verdict: str,
  evidence: str,
  ban: str,
  supersedes: z.array(str).default([]),
  // A FAIL verdict that proves this dead end; makes the tombstone binding at once.
  verdictId: z.string().trim().optional(),
});

export const decisionSchema = z.object({
  decisionId: z.string().trim().min(1).optional(),
  track: z.string().trim().default("global"),
  verdict: str,
  evidence: str,
  ban: str,
  status: decisionStatusSchema.default("active"),
  createdAtUtc: z.string().nullable().optional(),
  supersededBy: z.string().nullable().optional(),
  supersededAtUtc: z.string().nullable().optional(),
  supersededReason: z.string().nullable().optional(),
  // What makes it binding: "user" or "verdict:<id>". Absent on records from before this rule.
  basis: z.string().nullable().optional(),
  pendingSupersedes: z.array(z.string()).optional(),
});
export type DecisionRecord = Omit<z.infer<typeof decisionSchema>, "decisionId"> & {
  decisionId: string;
};

const decisionsArraySchema = z
  .array(decisionSchema)
  .default([])
  .transform((arr): DecisionRecord[] =>
    arr.map((d, idx) => ({
      ...d,
      decisionId: d.decisionId || `DEC-${idx + 1}`,
    })),
  );
export const scheduleVerdictSchema = z.enum([
  "HEALTHY",
  "NO_MATERIAL_CHANGE",
  "WATCH",
  "WARNING",
  "CRITICAL",
  "FAILED",
  "UNKNOWN",
]);
export type ScheduleVerdict = z.infer<typeof scheduleVerdictSchema>;
export const notifyPolicySchema = z.enum(["on_issue", "always", "off"]);
export type NotifyPolicy = z.infer<typeof notifyPolicySchema>;

export const scheduleTierSchema = z.enum(["liveness", "quality", "meta"]);
export type ScheduleTier = z.infer<typeof scheduleTierSchema>;

export const findingSeveritySchema = z.enum(["critical", "warning", "info"]);
export type FindingSeverity = z.infer<typeof findingSeveritySchema>;
export const findingStatusSchema = z.enum([
  "open",
  "promoted",
  "resolved",
  "dismissed",
]);
export type FindingStatus = z.infer<typeof findingStatusSchema>;

export const scheduleFindingSchema = z.object({
  id: str,
  severity: findingSeveritySchema.default("warning"),
  category: z.string().trim().default("general"),
  title: str,
  detail: z.string().default(""),
  suggestion: z.string().default(""),
  status: findingStatusSchema.default("open"),
  alertId: z.string().nullable().optional(),
  threatens: threatSchema.optional(),
  reach: z.string().optional(),
  // Set by the plugin, never by the reporter. Undefined = legacy (no contract).
  blocking: z.boolean().optional(),
  // How many earlier runs of this schedule already reported the same finding.
  repeat: z.number().int().nonnegative().optional(),
});
export type ScheduleFinding = z.infer<typeof scheduleFindingSchema>;

const findingInputObjectSchema = z.object({
  id: str.optional(),
  severity: findingSeveritySchema.default("warning"),
  category: z.string().trim().default("general"),
  title: str,
  detail: z.string().default(""),
  suggestion: z.string().default(""),
  status: findingStatusSchema.optional(),
  threatens: threatSchema.optional(),
  reach: z.string().optional(),
});

const legacyFindingsArray = z
  .array(z.union([scheduleFindingSchema, str]))
  .default([])
  .transform((arr): ScheduleFinding[] =>
    arr.map((item, idx) =>
      typeof item !== "string"
        ? item
        : {
            id: `legacy-${idx + 1}`,
            severity: "warning",
            category: "general",
            title: item,
            detail: "",
            suggestion: "",
            status: "open",
          },
    ),
  );

export const scheduleReportSchema = z.object({
  runId: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  status: z.string().default("unknown"),
  startedAtUtc: z.string().nullable().default(null),
  endedAtUtc: z.string().nullable().default(null),
  verdict: scheduleVerdictSchema.default("UNKNOWN"),
  // What the reporter claimed before the plugin applied the contract filter.
  rawVerdict: scheduleVerdictSchema.nullable().optional(),
  summary: z.string().default(""),
  findings: legacyFindingsArray,
  reportPath: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  source: z.enum(["tool", "parsed"]).default("parsed"),
  acked: z.boolean().default(false),
});
export type ScheduleReport = z.infer<typeof scheduleReportSchema>;

export const scheduleRecordSchema = z.object({
  scheduleId: str,
  name: z.string().default(""),
  tier: scheduleTierSchema.default("liveness"),
  cron: z.string().default(""),
  timezone: z.string().default("Asia/Shanghai"),
  provider: z.string().default(""),
  status: z.enum(["active", "paused"]).default("active"),
  prompt: z.string().default(""),
  nextRunAtUtc: z.string().nullable().default(null),
  lastRunAtUtc: z.string().nullable().default(null),
  notifyPolicy: notifyPolicySchema.default("on_issue"),
  lastNotifiedRunId: z.string().nullable().default(null),
  lastReport: scheduleReportSchema.nullable().default(null),
  // Finding fingerprints the plugin has already seen from this schedule.
  seen: z
    .record(
      z.string(),
      z.object({
        firstSeenUtc: z.string(),
        lastRunId: z.string().nullable(),
        runs: z.number().int().positive(),
      }),
    )
    .optional(),
});
export type ScheduleRecord = z.infer<typeof scheduleRecordSchema>;

export const inputs = {
  get_status: z.object({ verbose: z.boolean().optional() }),
  register_worker: z.object(workerFields),
  close_worker: z.object({
    workerId: str,
    summary: str,
    // Escape hatch that leaves a visible mark: close although work is uncommitted.
    leaveUncommitted: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  }),
  draft_contract: contractFieldsInput.extend({
    track: str,
    note: z.string().trim().max(1000).optional(),
  }),
  request_review: z.object({
    track: str,
    kind: z.enum(["acceptance", "challenge"]).default("acceptance"),
    // What is under review. A commit, because uncommitted work cannot be judged twice.
    commit: str,
    worktree: z.string().trim().optional(),
    // Pointers only (where to look). Conclusions belong to the reviewer.
    note: z.string().trim().max(300).optional(),
    provider: z.string().trim().optional(),
  }),
  submit_verdict: z.object({
    track: str,
    kind: z.enum(["acceptance", "challenge"]).default("acceptance"),
    commit: z.string().trim().optional(),
    worktree: z.string().trim().optional(),
    note: z.string().trim().max(1000).optional(),
    criteria: z
      .array(
        z.object({
          evidenceId: str,
          result: z.enum(["pass", "fail", "not_tested"]),
          measured: z.string().default(""),
          baseline: z.string().default(""),
        }),
      )
      .default([]),
    redLinesBroken: z.array(str).default([]),
    findings: z.array(verdictFindingInput).default([]),
    summary: str,
  }),
  manage_hypothesis: z.discriminatedUnion("action", [
    hypothesis.extend({ action: z.literal("set") }),
    z.object({ action: z.literal("remove"), track: str, key: str }),
  ]),
  manage_alert: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("open"),
      alertId: str.optional(),
      ...alertFields,
    }),
    z.object({ action: z.literal("resolve"), alertId: str }),
  ]),
  ack_audit: z.object({ path: str, sha256: str }),
  add_decision: decisionInputSchema,
  supersede_decision: z.object({
    decisionId: str,
    supersededBy: str.optional(),
    reason: str.optional(),
  }),
  prepare_handoff: z.object({ notes: z.string().trim().max(4000).optional() }),
  submit_report: z.object({
    scheduleId: str.optional(),
    verdict: z.enum([
      "HEALTHY",
      "NO_MATERIAL_CHANGE",
      "WATCH",
      "WARNING",
      "CRITICAL",
    ]),
    summary: str,
    findings: z.array(z.union([findingInputObjectSchema, str])).default([]),
    reportPath: str.optional(),
    notifyChief: z.boolean().optional(),
  }),
};
// Provider function tools require an object at the root. The action parser
// below still enforces the required fields for each operation.
// Hypotheses and red alerts are retired as agent tools: the contract carries what they held.
const { manage_hypothesis: _h, manage_alert: _a, ...agentInputs } = inputs;
export const toolInputs = {
  ...agentInputs,
  submit_report: z.object({
    scheduleId: str.optional(),
    verdict: z.enum([
      "HEALTHY",
      "NO_MATERIAL_CHANGE",
      "WATCH",
      "WARNING",
      "CRITICAL",
    ]),
    summary: str,
    findings: z
      .array(
        z.object({
          id: str.optional(),
          severity: findingSeveritySchema.optional(),
          category: z.string().optional(),
          title: str,
          detail: z.string().optional(),
          suggestion: z.string().optional(),
          threatens: threatSchema.optional(),
          reach: z.string().optional(),
        }),
      )
      .default([]),
    reportPath: str.optional(),
    notifyChief: z.boolean().optional(),
  }),
};
// User-only contract operations: reachable from the panel RPC, never exposed as agent tools.
export const userOnlyOps = [
  "resolve_all_alerts",
  "register_reviewer",
  "confirm_decision",
  "reject_decision",
  "restore_decision",
  "edit_contract",
  "lock_contract",
  "discard_draft",
  "resume_contract",
  "delete_contract",
] as const;
export const actionSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("crown"),
    agentId: str,
    label: str,
    workspaceId: str.optional(),
  }),
  z.object({ op: z.literal("off"), agentId: str }),
  z.object({
    op: z.literal("rotate"),
    agentId: str,
    notes: z.string().trim().max(4000).optional(),
    archivePrevious: z.boolean().optional(),
  }),
  z.object({ op: z.literal("rules"), patterns }),
  z.object({ op: z.literal("set_audit_paths"), paths }),
  z.object({
    op: z.literal("set_preferences"),
    preferences: z.string().trim().max(4000),
  }),
  z.object({ op: z.literal("restore_decision"), decisionId: str }),
  z.object({ op: z.literal("confirm_decision"), decisionId: str }),
  z.object({ op: z.literal("resolve_all_alerts") }),
  z.object({
    op: z.literal("register_reviewer"),
    reviewer: z.object({
      agentId: str,
      track: str,
      kind: z.enum(["acceptance", "challenge"]),
      provider: z.string(),
      commit: z.string(),
      noteLength: z.number().int().nonnegative(),
    }),
  }),
  z.object({ op: z.literal("reject_decision"), decisionId: str }),
  z.object({
    op: z.literal("edit_contract"),
    track: str,
    fields: contractFieldsInput,
  }),
  z.object({
    op: z.literal("lock_contract"),
    track: str,
    expect: z.string().max(64).optional(),
    reason: z.string().trim().max(1000).optional(),
  }),
  z.object({ op: z.literal("discard_draft"), track: str }),
  z.object({ op: z.literal("resume_contract"), track: str }),
  z.object({ op: z.literal("delete_contract"), track: str }),
  z.object({ op: z.literal("sync_schedules") }),
  z.object({
    op: z.literal("manage_schedule"),
    data: z.discriminatedUnion("action", [
      z.object({
        action: z.literal("create"),
        name: str,
        tier: scheduleTierSchema.default("liveness"),
        cron: str,
        timezone: str.default("Asia/Shanghai"),
        provider: z.string().trim().optional(),
        prompt: str,
        notifyPolicy: notifyPolicySchema.default("on_issue"),
      }),
      z.object({
        action: z.literal("update"),
        scheduleId: str,
        name: str.optional(),
        tier: scheduleTierSchema.optional(),
        cron: str.optional(),
        timezone: str.optional(),
        provider: z.string().trim().optional(),
        prompt: str.optional(),
        notifyPolicy: notifyPolicySchema.optional(),
      }),
      z.object({
        action: z.enum(["pause", "resume", "run_once", "delete", "ack_report"]),
        scheduleId: str,
      }),
      z.object({
        action: z.literal("upsert_finding"),
        scheduleId: str,
        finding: findingInputObjectSchema,
      }),
      z.object({
        action: z.literal("set_finding_status"),
        scheduleId: str,
        findingId: str,
        status: findingStatusSchema,
      }),
      z.object({
        action: z.literal("delete_finding"),
        scheduleId: str,
        findingId: str,
      }),
      z.object({
        action: z.literal("promote_finding"),
        scheduleId: str,
        findingId: str,
        alertId: str.optional(),
        severity: alertFields.severity.optional(),
        source: str.optional(),
        summary: str.optional(),
      }),
    ]),
  }),
  ...Object.entries(inputs).map(([op, input]) =>
    z.object({ op: z.literal(op as keyof typeof inputs), data: input }),
  ),
]);
export type Action = z.infer<typeof actionSchema>;
const chiefSchema = z.object({
  agentId: str,
  label: str,
  workspaceId: str.optional(),
  boundAtUtc: str,
  ...thresholds,
  compactCount: z.number(),
  turns: z.number(),
  lastTurn: z.string().nullable(),
  lastCompactTurn: z.string().optional(),
  handoffRequired: z.boolean(),
});
export const stateSchema = z.object({
  workspaceId: str,
  root: z.string(),
  generation: z.number().int().nonnegative().default(1),
  previousChiefAgentId: z.string().nullable().default(null),
  handoffNotes: z.string().default(""),
  projectPreferences: z.string().default(""),
  chief: chiefSchema.nullable(),
  hypotheses: z.array(hypothesis),
  workers: z.array(
    z.object({
      ...workerFields,
      workerId: str,
      workspaceId: str.optional(),
      status: z.enum(["active", "closed"]),
      startedAtUtc: str,
      endedAtUtc: str.nullable(),
      summary: z.string(),
      staleReason: z.string().nullable().optional(),
      lastObservedStatus: z.string().nullable().optional(),
      deliveredCommit: z.string().nullable().optional(),
      uncommittedAtClose: z.number().int().nullable().optional(),
      uncommittedReason: z.string().nullable().optional(),
      repoDirty: z.number().int().nullable().optional(),
    }),
  ),
  contracts: z.array(contractSchema).default([]),
  // Review sessions the plugin itself dispatched; only they may submit a verdict.
  reviewers: z
    .array(
      z.object({
        agentId: str,
        track: str,
        revision: z.number().int(),
        kind: z.enum(["acceptance", "challenge"]),
        provider: z.string().default(""),
        commit: z.string().default(""),
        noteLength: z.number().int().nonnegative().default(0),
        createdAtUtc: str,
        verdictId: z.string().nullable().default(null),
      }),
    )
    .default([]),
  verdicts: z.array(verdictSchema).default([]),
  repo: repoSchema.nullable().default(null),
  redAlerts: z.array(
    z.object({
      ...alertFields,
      alertId: str,
      status: z.enum(["open", "resolved"]),
      openedAtUtc: str,
      resolvedAtUtc: str.nullable(),
    }),
  ),
  deniedCommandPatterns: patterns,
  auditPaths: paths.default([]),
  decisions: decisionsArraySchema,
  schedules: z.array(scheduleRecordSchema).default([]),
  auditFiles: z.array(
    z.object({
      path: str,
      sha256: str,
      verdict: str,
      unacked: z.boolean(),
      mtimeUtc: str,
    }),
  ),
});
export type State = z.infer<typeof stateSchema>;
export const scope = z.object({ workspaceId: str });
export const control = defineRpc({
  name: "tower.control",
  input: scope.extend({ action: actionSchema }),
  output: z.object({ state: stateSchema, brief: z.string().optional() }),
});
export const changes = defineSubscription({
  name: "tower.state",
  input: scope,
  event: stateSchema,
});
export const overview = defineSubscription({
  name: "tower.overview",
  input: z.object({}),
  event: z.array(stateSchema),
});
