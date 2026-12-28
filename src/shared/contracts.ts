// Wire contracts: one declaration per payload the HTTP API emits, shared by the daemon and the
// dashboard. Both sides import from here, so a field added on one side cannot drift from the other.
//
// Only types, type-only imports and dependency-free literal tuples belong here: Vite bundles this
// file directly into the client, so a zod or `node:` import would leak a server concern across the
// boundary. Validation schemas stay beside their producer and derive nothing from this file.

import type { PoolGroup, ReasoningEffort } from './models.js';

export const PR_POLICY_VALUES = ['all', 'docs_only', 'issues_only', 'none'] as const;

export type PrPolicy = (typeof PR_POLICY_VALUES)[number];

export const BACKLOG_CONCURRENCY_VALUES = ['single', 'per_repo', 'per_runner'] as const;

export type BacklogConcurrency = (typeof BACKLOG_CONCURRENCY_VALUES)[number];

export type TaskTier = 'immediate' | 'backlog' | 'routine';

/** The server never emits `running`; a live task is `claimed` or `executing`. */
export type TaskStatus =
  'queued' | 'claimed' | 'executing' | 'completed' | 'no_changes' | 'failed' | 'aborted';

export type BacklogStatus =
  'pending' | 'dispatched' | 'paused' | 'completed' | 'failed' | 'canceled';

/** Settled backlog rows: nothing will schedule them again, so the UI may hide or clear them. */
export const FINISHED_BACKLOG_STATUS_VALUES = ['completed', 'canceled'] as const;

export type ScheduleMode = 'immediate' | 'pre_reset';

export const PROBE_SOURCES = ['connect_rpc', 'cli', 'unreachable', 'auth_required'] as const;

export type ProbeSource = (typeof PROBE_SOURCES)[number];

export interface CascadeHop {
  model: string;
  effort: ReasoningEffort;
}

export interface QuotaBucket {
  bucketId: string;
  displayName: string;
  window?: string;
  remainingFraction: number;
  resetTime?: string;
  /** Absent when the pool reported no reset for this bucket, so it is not a 0-hour countdown. */
  hoursUntilReset?: number | null;
  description?: string;
  disabled?: boolean;
}

export interface QuotaBurnProjection {
  burnRatePerHour: number;
  projectedRemainingAtResetPercent: number;
  hoursUntilFloor: number | null;
}

export interface QuotaSnapshot {
  poolId: string;
  poolGroup: PoolGroup;
  displayName: string;
  /** Primary eval target (weekly). */
  remainingFraction: number;
  resetTime: string;
  hoursUntilReset: number;
  models: string[];
  overageEnabled?: boolean;
  remainingCredits?: number | null;
  burnProjection?: QuotaBurnProjection;
  weekly?: QuotaBucket;
  shortTerm?: QuotaBucket;
  buckets?: QuotaBucket[];
}

export interface BurnSample {
  at: string;
  remainingFraction: number;
  resetTime: string;
}

export interface QuotaHistoryPool {
  poolId: string;
  poolGroup: PoolGroup;
  displayName: string;
  samples: BurnSample[];
}

export interface QuotaHistoryReset {
  poolId: string;
  poolGroup: PoolGroup;
  at: string;
  kind: 'early_reset' | 'cycle_roll';
}

export interface QuotaHistoryTask {
  id: string;
  taskNumber: number;
  title: string;
  tier: TaskTier;
  poolGroup: PoolGroup;
  status: TaskStatus;
  startedAt: string;
  completedAt: string | null;
  durationMs: number;
}

export interface QuotaHistoryResponse {
  since: string;
  until: string;
  days: number;
  pools: QuotaHistoryPool[];
  resets: QuotaHistoryReset[];
  tasks: QuotaHistoryTask[];
}

export interface SentryPoolState {
  resetTime: string;
  remainingFraction: number;
  firedMilestones: string[];
  lastAlertSentAt?: string | null;
  samples?: BurnSample[];
}

export interface EarlyResetPool {
  poolId: string;
  displayName?: string;
  previousRemainingFraction: number;
  remainingFraction: number;
  previousResetTime: string;
  resetTime: string;
}

export interface EarlyResetNotice {
  detectedAt: string;
  pools: EarlyResetPool[];
}

export interface SentryAlertState {
  version: number;
  lastProbeAt: string;
  lastProbeSource: ProbeSource;
  authRequired?: boolean;
  authErrorMessage?: string;
  pools: Record<string, SentryPoolState>;
  earlyResetNotice?: EarlyResetNotice | null;
}

export interface RunnerSystemInfo {
  hostname?: string;
  platform?: string;
  arch?: string;
  agyVersion?: string | null;
}

export interface SwarmRunnerRecord {
  runnerId: string;
  name: string;
  labels: string[];
  repositories: string[];
  systemInfo: RunnerSystemInfo;
  enabled: boolean;
  hasToken: boolean;
  activeTaskId?: string;
  status: 'idle' | 'busy' | 'offline';
  registeredAt: string;
  lastSeenAt: string;
}

export interface RunnersResponse {
  runners: SwarmRunnerRecord[];
  /** False when the coordinator holds no GitHub token: runners cannot push, open PRs or file issues. */
  credentialsAvailable: boolean;
}

export interface RunnerRegistrationTokenResult {
  id: string;
  registrationToken: string;
  nameHint?: string;
  labels: string[];
  repositories: string[];
  expiresAt: string;
  createdAt: string;
}

export interface SwarmTask {
  id: string;
  taskNumber: number;
  title: string;
  tier: TaskTier;
  originId?: string;
  originNumber?: number;
  originIssueNumber?: number;
  originTitle?: string;
  createdAt: string;
  updatedAt: string;
  repositoryId: string;
  repositoryName: string;
  repositoryPath: string;
  cloneUrl?: string;
  defaultBranch: string;
  prompt: string;
  requestedBy: string;
  prPolicy?: PrPolicy;
  scheduleMode: ScheduleMode;
  requiredLabels: string[];
  model: string;
  cascade: CascadeHop[];
  poolGroup: PoolGroup;
  effort: ReasoningEffort;
  allowOverage: boolean;
  pushBranch: boolean;
  autoCreatePr: boolean;
  continueBranch?: string;
  existingPrUrl?: string;
  prUrl?: string;
  issueUrls?: string[];
  expiresAt?: string;
  status: TaskStatus;
  runnerId?: string;
  claimedAt?: string;
  heartbeatAt?: string;
  completedAt?: string;
  branchName?: string;
  output?: string;
  /** What the run did, for a row that shipped nothing: derived from the stored output tail. */
  summary?: string;
  error?: string;
  durationMs: number;
  numTurns?: number;
  totalTokens?: number;
  thinkingTokens?: number;
}

export interface BacklogTaskRecord {
  id: string;
  taskNumber: number;
  title: string;
  prompt: string;
  repositoryId: string;
  cascade: CascadeHop[];
  autoCreatePr: boolean;
  priorityOrder: number;
  status: BacklogStatus;
  attemptCount: number;
  maxAttempts: number;
  lastError?: string;
  swarmTaskId?: string;
  githubIssueNumber?: number;
  githubIssueUrl?: string;
  blockedBy: number[];
  createdAt: string;
  updatedAt: string;
}

export type RoutineEligibilityState =
  | 'disabled'
  | 'running'
  | 'ready'
  | 'waiting_window'
  | 'cycle_complete'
  | 'cycle_failed'
  | 'pool_disabled'
  | 'low_headroom'
  | 'no_telemetry';

export interface RoutineEligibilityStatus {
  state: RoutineEligibilityState;
  label: string;
  detail: string;
}

/** How a routine picks among its repositories: one run on the first, one rotating, or one each. */
export const ROUTINE_REPO_STRATEGY_VALUES = ['first_only', 'round_robin', 'parallel'] as const;

export type RoutineRepoStrategy = (typeof ROUTINE_REPO_STRATEGY_VALUES)[number];

export const ROUTINE_TRIGGER_MODE_VALUES = ['pre_reset', 'on_reset'] as const;

export type RoutineTriggerMode = (typeof ROUTINE_TRIGGER_MODE_VALUES)[number];

export const ROUTINE_PR_MODE_VALUES = ['per_run', 'rolling'] as const;

export type RoutinePrMode = (typeof ROUTINE_PR_MODE_VALUES)[number];

export const TRACKED_PR_STATE_VALUES = ['open', 'merged', 'closed'] as const;

export type TrackedPrState = (typeof TRACKED_PR_STATE_VALUES)[number];

export const TRACKED_PR_MERGEABLE_VALUES = ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'] as const;

export type TrackedPrMergeable = (typeof TRACKED_PR_MERGEABLE_VALUES)[number];

export const TRACKED_PR_CI_STATE_VALUES = ['passing', 'failing', 'pending', 'unknown'] as const;

export type TrackedPrCiState = (typeof TRACKED_PR_CI_STATE_VALUES)[number];

export const RUNNER_EXTENSION_KIND_VALUES = ['skill', 'rule'] as const;

export type RunnerExtensionKind = (typeof RUNNER_EXTENSION_KIND_VALUES)[number];

export const RUNNER_EXTENSION_NAME_RE = /^[a-z0-9][a-z0-9-_]*$/;

export interface RunnerExtensionRecord {
  id: string;
  kind: RunnerExtensionKind;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RunnerExtensionPayload {
  kind: RunnerExtensionKind;
  name: string;
  description: string;
  content: string;
}

export interface RunnerExtensionsBundle {
  hash: string;
  extensions: RunnerExtensionPayload[];
}

export interface TrackedPrRecord {
  repositoryId: string;
  prNumber: number;
  prUrl: string;
  branchName: string | null;
  headSha: string | null;
  originTier: TaskTier | null;
  originId: string | null;
  latestTaskId: string | null;
  state: TrackedPrState;
  isDraft: boolean;
  mergeable: TrackedPrMergeable;
  ciState: TrackedPrCiState;
  failingChecks: string[];
  healAttempts: number;
  lastHealedSha: string | null;
  lastAuthorLogin: string | null;
  lastPolledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoutineTaskRecord {
  id: string;
  taskNumber: number;
  title: string;
  prompt: string;
  /** Mirrors `repositoryIds[0]`; every pre-multi-repo reader still resolves its target from here. */
  repositoryId: string;
  repositoryIds: string[];
  repoStrategy: RoutineRepoStrategy;
  /** Rotating index into `repositoryIds`, advanced only by a `round_robin` spawn. */
  repoCursor: number;
  cascade: CascadeHop[];
  autoCreatePr: boolean;
  prPolicy?: PrPolicy;
  prMode: RoutinePrMode;
  enabled: boolean;
  sortOrder: number;
  triggerBeforeResetHours: number | null;
  triggerMode: RoutineTriggerMode;
  minHeadroomPercent: number | null;
  lastTriggeredResetTime?: string;
  lastTriggeredCycles: Record<string, string>;
  lastTaskId?: string;
  createdAt: string;
  updatedAt: string;
  /** Computed per read from live telemetry, so it is absent on the stored row itself. */
  eligibility?: RoutineEligibilityStatus;
}

export const ROUTINE_AUDIT_SEVERITY_VALUES = ['info', 'warning', 'critical'] as const;

export type RoutineAuditSeverity = (typeof ROUTINE_AUDIT_SEVERITY_VALUES)[number];

export const ROUTINE_AUDIT_CATEGORY_VALUES = [
  'overlap',
  'prompt',
  'schedule',
  'reliability',
  'policy',
  'other',
] as const;

export type RoutineAuditCategory = (typeof ROUTINE_AUDIT_CATEGORY_VALUES)[number];

export interface RoutineAuditRoutineStats {
  routineId: string;
  title: string;
  enabled: boolean;
  runs: number;
  noOpPercent: number;
  failPercent: number;
  prsOpened: number;
  prsMerged: number;
  prsClosed: number;
  avgDurationMs: number;
  avgTokens: number;
}

export interface RoutineAuditRepoOverlap {
  repositoryId: string;
  routineIds: string[];
}

export interface RoutineAuditStats {
  generatedAt: string;
  routines: RoutineAuditRoutineStats[];
  repoOverlap: RoutineAuditRepoOverlap[];
}

export interface RoutineAuditRoutinePatch {
  title?: string;
  prompt?: string;
  repositoryIds?: string[];
  repoStrategy?: RoutineRepoStrategy;
  cascade?: CascadeHop[];
  prMode?: RoutinePrMode;
  prPolicy?: PrPolicy | null;
  enabled?: boolean;
  triggerMode?: RoutineTriggerMode;
  triggerBeforeResetHours?: number | null;
  minHeadroomPercent?: number | null;
}

export type RoutineAuditAction =
  | { type: 'update_routine'; routineId: string; patch: RoutineAuditRoutinePatch }
  | { type: 'disable_routine'; routineId: string }
  | {
      type: 'merge_routines';
      targetRoutineId: string;
      absorbedRoutineIds: string[];
      patch?: RoutineAuditRoutinePatch;
    };

export interface RoutineAuditFinding {
  id: string;
  severity: RoutineAuditSeverity;
  category: RoutineAuditCategory;
  title: string;
  detail: string;
  routineIds: string[];
  evidence: string;
  action?: RoutineAuditAction;
}

export interface RoutineAuditReport {
  generatedAt: string;
  model: string;
  effort: ReasoningEffort;
  routinesHash: string;
  summary: string;
  findings: RoutineAuditFinding[];
}

export interface RoutineAuditResponse {
  stats: RoutineAuditStats;
  report: RoutineAuditReport | null;
  stale: boolean;
  inFlight: boolean;
}

export interface RoutineAuditApplyResult {
  success: boolean;
  updated: RoutineTaskRecord[];
}

export interface DeliveryChannelResult {
  success: boolean;
  error?: string;
  /** The notification type was switched off: the event is logged and recorded, never delivered. */
  suppressed?: boolean;
}

export const NOTIFICATION_DESTINATION_TYPES = ['discord', 'webhook'] as const;

export type NotificationDestinationType = (typeof NOTIFICATION_DESTINATION_TYPES)[number];

/** One configured push destination. `config` holds the type's own secrets and identifiers. */
export interface NotificationDestination {
  id: string;
  type: NotificationDestinationType;
  label: string;
  enabled: boolean;
  pingOwner: boolean;
  config: Record<string, unknown>;
}

export type ForecastTierStatus = 'ready' | 'holding' | 'blocked' | 'off';

export interface ForecastTierGate {
  status: ForecastTierStatus;
  reason: string;
  summary?: string;
}

export interface ForecastActiveRun {
  id: string;
  title: string;
  poolGroup: PoolGroup;
  startedAt: string;
  runnerName?: string | null;
}

export interface ForecastNextAction {
  kind: 'backlog' | 'routine';
  title: string;
  poolGroup: PoolGroup | null;
  detail: string;
}

export interface ForecastWindow {
  kind: 'burn_active' | 'burn_upcoming' | 'quench';
  poolGroup: PoolGroup | null;
  startedAt: string;
  endsAt: string;
  headroomPercent?: number | null;
}

export interface ForecastLiveDetails {
  runnersOnline: number;
  activeCount: number;
  pendingBacklogCount: number;
  readyRoutineCount: number;
  activeRun: ForecastActiveRun | null;
  nextUp: ForecastNextAction | null;
  window: ForecastWindow | null;
}

export interface DispatchForecast {
  evaluatedAt: string;
  headline: string;
  state: 'running' | 'burning' | 'armed' | 'quenched' | 'holding';
  tone: ForecastTierStatus;
  pool: PoolGroup | null;
  gates: {
    manual: ForecastTierGate;
    backlog: ForecastTierGate;
    routines: ForecastTierGate;
  };
  overageAllowed: boolean;
  warnings: string[];
  live?: ForecastLiveDetails;
}

export interface AlertEvent {
  id: number;
  firedAt: string;
  poolId: string;
  /** `milestone` or `early_reset` today; the column is open so a new kind reads without a migration. */
  kind: string;
  milestoneHours: number | null;
  headroomPercent: number | null;
  resetTime: string;
  channels: Record<string, DeliveryChannelResult>;
}

export interface AlertEventPage {
  events: AlertEvent[];
  nextBefore: string | null;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  ts: string;
  level: LogLevel;
  message: string;
}

/** Agent output tail a heartbeat carries, in UTF-16 units (what `tailWindow` caps). */
export const HEARTBEAT_TAIL_BYTES = 16 * 1024;

/** Body ceiling the control plane enforces; the runner clips its status report to fit inside it. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;

/** Longest registration token lifetime the control plane accepts (30 days). */
export const MAX_REGISTRATION_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
