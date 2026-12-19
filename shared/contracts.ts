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
  // Turn counts are shown for reference only; compactions are what force a handoff.
  maxCompacts: num.default(4),
};
export const configSchema = z
  .object({
    ...thresholds,
    chiefPreferences: z.string().trim().max(4000).default(""),
    auditPaths: paths.default([]),
    deniedCommandPatterns: patterns.default([]),
    // Rotate to a fresh Chief without waiting for the user once the compaction limit is hit.
    autoRotate: z.boolean().default(true),
    // An acceptance PASS closes the track: its contract leaves every prompt and status.
    archiveOnPass: z.boolean().default(true),
    // Work done without a contract is not reviewed; past this size the user is told.
    largeChangeFiles: num.default(5),
    largeChangeLines: num.default(150),
    autoRename: z.boolean().default(false),
    autoPin: z.boolean().default(true),
    notifyChief: z.boolean().default(false),
    // Governance: who may define success, who may declare it, and repo hygiene.
    requireContract: z.boolean().default(false),
    // Off by default: the review is already isolated by its own session, checkout and brief.
    reviewerProviderMustDiffer: z.boolean().default(false),
    failStreakHalt: num.default(5),
    // Routine FAIL rounds the plugin automatically sends back to the Worker before waking Chief (0 = off).
    autoFixRounds: z.number().int().min(0).max(3).default(1),
    autoSyncMain: z.boolean().default(true),
    forceRemoteBase: z.boolean().default(true),
    // provider or provider/model used for reviewers the plugin dispatches.
    reviewerProvider: z.string().trim().default(""),
    // "" / "unattended" = the provider's no-prompt mode, so a review never waits on the user;
    // "default" = whatever the provider starts in; anything else = that mode name.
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

// ---- Intent contract: owned by the user, read-only for every agent. ----
export const tierSchema = z.enum(["low", "mid", "high"]);
export type Tier = z.infer<typeof tierSchema>;
// delivery: build or ship a target outcome that must meet every threshold.
// study: test a hypothesis or run a fair comparison; rigorous disproof passes just like confirmation.
export const contractKindSchema = z.enum(["delivery", "study"]);
export type ContractKind = z.infer<typeof contractKindSchema>;
// deliverable: something the work must produce; the Worker is told and answers for it.
// measure: how quality is judged; only the independent reviewer checks it, and the Worker
// is not shown it, so it cannot work towards the number.
export const evidenceKindSchema = z.enum(["deliverable", "measure"]);
export type EvidenceKind = z.infer<typeof evidenceKindSchema>;
const evidenceItem = z.object({
  id: str,
  text: str,
  // Contracts from before the split keep their old behaviour: the Worker sees everything.
  kind: evidenceKindSchema.default("deliverable"),
  // True when doing nothing (the current baseline) must NOT satisfy this item.
  noopFails: z.boolean().default(false),
});
export const contractFieldsSchema = z.object({
  kind: contractKindSchema.default("delivery"),
  goal: z.string().trim().default(""),
  boundary: z.string().trim().default(""),
  evidence: z.array(evidenceItem).default([]),
  redLines: z.array(str).default([]),
  tier: tierSchema.default("mid"),
  // The model that reviews this track, e.g. "codex/gpt-5.4". Empty: chosen at review time.
  reviewer: z.string().default(""),
});
export type ContractFields = z.infer<typeof contractFieldsSchema>;
const contractFieldsInput = z.object({
  kind: contractKindSchema.default("delivery"),
  goal: z.string().trim().max(2000),
  boundary: z.string().trim().max(2000),
  evidence: z
    .array(
      z.object({
        id: str.optional(),
        text: str.max(1000),
        noopFails: z.boolean().optional(),
        kind: evidenceKindSchema.optional(),
      }),
    )
    .max(20),
  redLines: z.array(str.max(500)).max(20).default([]),
  tier: tierSchema.default("mid"),
  reviewer: z.string().trim().max(80).optional(),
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
  // The current revision took effect without the user typing /lock (auto-lock was on).
  autoLocked: z.boolean().default(false),
  attempts: z.number().int().nonnegative().default(0),
  failStreak: z.number().int().nonnegative().default(0),
  halted: z.boolean().default(false),
  // Set when the track is done. An archived contract is kept for the record only.
  archivedAtUtc: z.string().nullable().default(null),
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
      // Passed in the previous round and not re-run in this one.
      carried: z.boolean().optional(),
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
  // 1 for a first review; higher when the same reviewer re-checked a fix.
  round: z.number().int().positive().default(1),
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
  // Why the last check could not bring the local default branch up to date; "" when it could.
  syncBlocked: z.string().default(""),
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
  // A FAIL verdict proving a dead end, or a PASS verdict on a study contract; makes the tombstone binding at once.
  verdictId: z.string().trim().optional(),
});

// ---- Shared bases: verified read-only datasets, benchmark harnesses or baseline bundles. ----
export const baseStatusSchema = z.enum(["active", "archived"]);
export type BaseStatus = z.infer<typeof baseStatusSchema>;
export const baseSchema = z.object({
  baseId: str,
  title: str,
  // File/directory path (project-relative or absolute) or git ref:path.
  location: str,
  // What Workers must reuse from it and what they must not rebuild on their own.
  usage: str,
  digest: z.string().default(""),
  status: baseStatusSchema.default("active"),
  // Provenance: "user", "verdict:<id>", or "chief".
  basis: z.string().nullable().default(null),
  createdAtUtc: str,
  archivedAtUtc: z.string().nullable().default(null),
});
export type SharedBase = z.infer<typeof baseSchema>;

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
export const scheduleKindSchema = z.enum(["patrol", "job"]);
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;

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
  // Reported again after the plugin's ledger had it closed.
  reopened: z.boolean().optional(),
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
  // patrol: read-only audit/patrol with ledger memory & contract review filter.
  // job: stateful scheduled workflow allowed to follow its prompt's own write allowlist.
  kind: scheduleKindSchema.default("patrol"),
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
        // Absent on entries written before patrols were shown the ledger.
        title: z.string().optional(),
        category: z.string().optional(),
        lastSeenUtc: z.string().optional(),
        // "closed": verified resolved (by a patrol, with evidence, or by the user).
        // "dismissed": the user will not act on it; reporting it again changes nothing.
        status: z.enum(["open", "closed", "dismissed"]).optional(),
        evidence: z.string().optional(),
        closedAtUtc: z.string().optional(),
        reopened: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
});
export type ScheduleRecord = z.infer<typeof scheduleRecordSchema>;

// ---- Insights: judgements for the user, not defects for the Chief. ----
// A headline has to read on its own: no ids, hashes or tool names.
const plainHeadline = str
  .max(60)
  .refine(
    (v) =>
      !/[0-9a-f]{12,}|[0-9a-f]{8}-[0-9a-f]{4}-|`|\bct_[a-z_]+/i.test(v),
    "结论要说人话：不要出现内部 ID、提交哈希、反引号或工具名",
  );
export const insightConfidenceSchema = z.enum(["confident", "signs", "guess"]);
const insightInput = z.object({
  // One sentence the user understands without any context.
  headline: plainHeadline,
  // What was actually seen: concrete evidence, numbers with a reference point.
  observed: str.max(500),
  // What it means for the user's goal if it is true.
  implication: str.max(500),
  // One concrete thing the user could consider doing.
  suggestion: str.max(500),
  confidence: insightConfidenceSchema.default("signs"),
});
export const insightSchema = insightInput.extend({
  insightId: str,
  // new: unread · kept: the user is holding on to it · adopted: handed to the Chief · dismissed: not useful
  status: z.enum(["new", "kept", "adopted", "dismissed"]).default("new"),
  agentId: z.string().nullable().default(null),
  scheduleId: z.string().nullable().default(null),
  createdAtUtc: str,
  decidedAtUtc: z.string().nullable().default(null),
});
export type Insight = z.infer<typeof insightSchema>;

// ---- Sentinels: hard invariants checked by running a command, never by a model. ----
export const sentinelSchema = z.object({
  sentinelId: str,
  name: str,
  command: str,
  // interval: run on a timer in the project root. worker_close: run in the worker's own
  // worktree when it closes; a failure keeps the lease open.
  when: z.enum(["interval", "worker_close"]).default("interval"),
  // critical: notify the user and open a critical alert. warning: a warning alert for the
  // Chief only; the user is not interrupted.
  severity: z.enum(["warning", "critical"]).default("critical"),
  everyMinutes: z.number().int().positive().default(60),
  timeoutSeconds: z.number().int().positive().max(3600).default(300),
  failThreshold: z.number().int().min(1).max(10).default(1),
  enabled: z.boolean().default(true),
  lastRunAtUtc: z.string().nullable().default(null),
  lastOk: z.boolean().nullable().default(null),
  lastOutput: z.string().default(""),
  failCount: z.number().int().nonnegative().default(0),
  failingSinceUtc: z.string().nullable().default(null),
  proposedCommand: z.string().nullable().default(null),
  proposedReason: z.string().nullable().default(null),
});
export type Sentinel = z.infer<typeof sentinelSchema>;
const sentinelInput = z.object({
  sentinelId: str.optional(),
  name: str.max(80),
  command: str.max(2000),
  when: z.enum(["interval", "worker_close"]).default("interval"),
  severity: z.enum(["warning", "critical"]).default("critical"),
  everyMinutes: z.number().int().positive().max(10080).default(60),
  timeoutSeconds: z.number().int().positive().max(3600).default(300),
  failThreshold: z.number().int().min(1).max(10).default(1),
  enabled: z.boolean().default(true),
});

export const handoffInputSchema = z.object({
  kind: z.enum(["contract", "task", "decision"]),
  summary: z.string().trim().max(4000).optional(),
  artifacts: z.array(str.max(500)).max(10).default([]),
  track: z.string().trim().max(80).optional(),
  verdict: z.string().trim().max(500).optional(),
  evidence: z.string().trim().max(1000).optional(),
  ban: z.string().trim().max(1000).optional(),
});
export type HandoffInput = z.infer<typeof handoffInputSchema>;

const reportExtras = {
  // Known findings the reporter verified as resolved; the title must be one from the ledger.
  resolved: z
    .array(z.object({
        title: str,
        evidence: str.min(6, "evidence 要写明是怎么验证已解决的").max(500),
      }))
    .max(30)
    .default([]),
  // At most two: scarcity is what keeps them worth reading.
  insights: z.array(insightInput).max(2).default([]),
};

export const inputs = {
  get_status: z.object({ verbose: z.boolean().optional() }),
  register_worker: z.object(workerFields),
  close_worker: z.object({
    workerId: str,
    summary: str,
    // Escape hatch that leaves a visible mark: close although work is uncommitted.
    leaveUncommitted: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
    // How the work ended. Anything but "completed" is an honest stop: the lease is released
    // without the contract's deliverables, and the reason goes on the ledger.
    outcome: z.enum(["completed", "partial", "blocked", "invalidated"]).optional(),
    // On a contracted track: where each deliverable of the contract ended up.
    delivered: z
      .array(z.object({ evidenceId: str, where: str.max(300) }))
      .max(20)
      .optional(),
  }),
  dispatch_worker: z.object({
    track: str,
    // One line for the ledger; the brief itself is written by the plugin from the contract.
    goal: str.max(200),
    // The workspace (usually a fresh worktree workspace) the Worker is created in.
    workspaceId: str,
    provider: str,
    leases: z.array(str).min(1),
    // Where to start or what to reuse. Not a place to restate the contract.
    note: z.string().trim().max(500).optional(),
    modeId: z.string().trim().optional(),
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
        z
          .object({
            evidenceId: str,
            result: z.enum(["pass", "fail", "not_tested"]),
            measured: z.string().default(""),
            baseline: z.string().default(""),
          })
          .strict(),
      )
      .default([]),
    redLinesBroken: z.array(str).default([]),
    findings: z.array(verdictFindingInput).default([]),
    summary: str,
  }),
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
  manage_base: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("set"),
      baseId: str.max(80),
      title: str.max(160),
      location: str.max(500),
      usage: str.max(600),
      digest: z.string().trim().max(128).optional(),
      verdictId: z.string().trim().optional(),
    }),
    z.object({
      action: z.literal("archive"),
      baseId: str.max(80),
    }),
  ]),
  prepare_handoff: z.object({ notes: z.string().trim().max(4000).optional() }),
  propose_sentinel: z.object({
    sentinelId: str,
    command: str.max(2000),
    reason: str.min(4, "请简要写明修改原因").max(300),
  }),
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
    ...reportExtras,
  }),
};
// Provider function tools require an object at the root. The action parser
// below still enforces the required fields for each operation.
// Red alerts are retired as an agent tool: the contract carries what they held.
const { manage_alert: _a, ...agentInputs } = inputs;
export const toolInputs = {
  ...agentInputs,
  // An agent drafting a contract has to say, for every item, whether the Worker must
  // produce it or the reviewer measures it.
  draft_contract: contractFieldsInput.extend({
    track: str,
    note: z.string().trim().max(1000).optional(),
    evidence: z
      .array(
        z.object({
          id: str.optional(),
          text: str.max(1000),
          noopFails: z.boolean().optional(),
          kind: evidenceKindSchema,
        }),
      )
      .max(20),
  }),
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
    ...reportExtras,
  }),
  decide_insight: z.object({
    insightId: str,
    decision: z.enum(["adopt", "keep", "dismiss", "reopen"]),
  }),
};
// User-only contract operations: reachable from the panel RPC, never exposed as agent tools.
export const userOnlyOps = [
  "register_reviewer",
  "confirm_decision",
  "reject_decision",
  "restore_decision",
  "edit_contract",
  "lock_contract",
  "discard_draft",
  "resume_contract",
  "delete_contract",
  "archive_contract",
  "unarchive_contract",
  "start_contract",
  "set_auto_lock",
  "manage_sentinel",
  "record_sentinel",
  "open_advisor",
  "prompt_handoff",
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
  z.object({ op: z.literal("set_auto_lock"), on: z.boolean() }),
  z.object({ op: z.literal("restore_decision"), decisionId: str }),
  z.object({ op: z.literal("confirm_decision"), decisionId: str }),
  z.object({
    op: z.literal("register_reviewer"),
    reviewer: z.object({
      agentId: str,
      track: str,
      kind: z.enum(["acceptance", "challenge"]),
      provider: z.string(),
      commit: z.string(),
      noteLength: z.number().int().nonnegative(),
      worktree: z.string().nullable().optional(),
      workspaceId: z.string().nullable().optional(),
      previousVerdictId: z.string().nullable().optional(),
      round: z.number().int().positive().optional(),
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
    reason: z.string().trim().max(1000).optional(),
  }),
  z.object({ op: z.literal("discard_draft"), track: str }),
  z.object({ op: z.literal("resume_contract"), track: str }),
  z.object({ op: z.literal("delete_contract"), track: str }),
  z.object({ op: z.literal("archive_contract"), track: str }),
  z.object({ op: z.literal("unarchive_contract"), track: str }),
  // The user's /contract: the only way a new track enters the contract process.
  z.object({ op: z.literal("start_contract"), requirement: str.max(4000) }),
  z.object({
    op: z.literal("decide_insight"),
    insightId: str,
    decision: z.enum(["adopt", "keep", "dismiss", "reopen"]),
  }),
  z.object({
    op: z.literal("manage_sentinel"),
    data: z.discriminatedUnion("action", [
      z.object({ action: z.literal("upsert"), sentinel: sentinelInput }),
      z.object({
        action: z.enum([
          "delete",
          "run",
          "approve_proposal",
          "reject_proposal",
        ]),
        sentinelId: str,
      }),
    ]),
  }),
  // Written by the plugin after it ran the command; never by an agent or the panel.
  z.object({
    op: z.literal("record_sentinel"),
    sentinelId: str,
    ok: z.boolean(),
    output: z.string(),
    suppressed: z.boolean().optional(),
  }),
  z.object({ op: z.literal("handoff_to_chief"), data: handoffInputSchema }),
  z.object({
    op: z.literal("open_advisor"),
    preset: z.enum(["progress", "audit", "brainstorm"]).default("progress"),
    provider: z.string().trim().optional(),
  }),
  z.object({
    op: z.literal("prompt_handoff"),
    agentId: str,
    kind: z.enum(["contract", "task", "decision"]),
  }),
  z.object({ op: z.literal("sync_schedules") }),
  z.object({
    op: z.literal("manage_schedule"),
    data: z.discriminatedUnion("action", [
      z.object({
        action: z.literal("create"),
        name: str,
        tier: scheduleTierSchema.default("liveness"),
        kind: scheduleKindSchema.default("patrol"),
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
        kind: scheduleKindSchema.optional(),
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
  // The Chief's drafts take effect at once, without the user typing /lock.
  autoLock: z.boolean().default(false),
  chief: chiefSchema.nullable(),
  workers: z.array(
    z.object({
      ...workerFields,
      workerId: str,
      workspaceId: str.optional(),
      provider: str.optional(),
      modeId: str.optional(),
      status: z.enum(["active", "closed"]),
      startedAtUtc: str,
      endedAtUtc: str.nullable(),
      summary: z.string(),
      staleReason: z.string().nullable().optional(),
      lastObservedStatus: z.string().nullable().optional(),
      idleSinceUtc: z.string().nullable().optional(),
      idleNotified: z.boolean().optional(),
      closeNoticePending: z.boolean().optional(),
      deliveredCommit: z.string().nullable().optional(),
      // Created and briefed by the plugin from the contract (ct_dispatch_worker).
      briefed: z.boolean().optional(),
      outcome: z.enum(["completed", "partial", "blocked", "invalidated"]).optional(),
      delivered: z
        .array(z.object({ evidenceId: z.string(), where: z.string() }))
        .optional(),
      uncommittedAtClose: z.number().int().nullable().optional(),
      uncommittedReason: z.string().nullable().optional(),
      // Size of what was delivered, against where the branch left the default branch.
      changedFiles: z.number().int().nullable().optional(),
      changedLines: z.number().int().nullable().optional(),
      // Delivered with no contract in force on its track, so nobody independent checked it.
      unreviewed: z.boolean().optional(),
      repoDirty: z.number().int().nullable().optional(),
    }),
  ),
  contracts: z.array(contractSchema).default([]),
  // Set by the user's /contract; while it is open the Chief may draft contracts for new tracks.
  contractRequest: z
    .object({ requirement: z.string(), requestedAtUtc: str })
    .nullable()
    .default(null),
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
        // Set when the reviewer session died or was archived before submitting a verdict.
        closedReason: z.string().nullable().optional(),
        // The reviewer's own checkout of the commit under review; removed once it is done.
        worktree: z.string().nullable().default(null),
        // The Paseo workspace made for the checkout, inside the project; archived with it.
        workspaceId: z.string().nullable().default(null),
        // The reviewer's workspace has been archived (or there was none to archive).
        tidied: z.boolean().default(false),
        // Set when this seat is a re-check of a fix by the reviewer who failed the last one.
        previousVerdictId: z.string().nullable().default(null),
        round: z.number().int().positive().default(1),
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
  bases: z.array(baseSchema).default([]),
  decisions: decisionsArraySchema,
  schedules: z.array(scheduleRecordSchema).default([]),
  insights: z.array(insightSchema).default([]),
  sentinels: z.array(sentinelSchema).default([]),
  advisorAgentIds: z.array(str).default([]),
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
  output: z.object({
    state: stateSchema,
    brief: z.string().optional(),
    agentId: z.string().optional(),
  }),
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
