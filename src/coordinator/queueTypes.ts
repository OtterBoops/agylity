import type { BacklogStatus, CascadeHop, ScheduleMode, TaskStatus, TaskTier } from './models.js';
import type {
  PrPolicy,
  RoutinePrMode,
  RoutineRepoStrategy,
  RoutineTriggerMode,
  RunnerSystemInfo,
  SwarmTask,
} from '../shared/contracts.js';

export interface EnqueueTaskInput {
  id?: string;
  taskNumber?: number;
  title?: string;
  tier?: TaskTier;
  originId?: string;
  originNumber?: number;
  originIssueNumber?: number;
  originTitle?: string;
  repositoryId?: string;
  repositoryName: string;
  repositoryPath?: string;
  cloneUrl?: string;
  defaultBranch?: string;
  prompt: string;
  requestedBy?: string;
  prPolicy?: PrPolicy;
  scheduleMode?: ScheduleMode;
  requiredLabels?: string[];
  cascade?: readonly CascadeHop[];
  allowOverage?: boolean;
  pushBranch?: boolean;
  autoCreatePr?: boolean;
  continueBranch?: string;
  existingPrUrl?: string;
  expiresAt?: string;
}

export interface BacklogOriginRef {
  id: string;
  attemptCount: number;
}

export interface ClaimTaskOptions {
  runnerId: string;
  runnerName?: string;
  labels?: string[];
  repositories?: string[];
  systemInfo?: RunnerSystemInfo;
  /** Skip the idle heartbeat write when re-checking on an in-flight long-poll wakeup. */
  skipIdleHeartbeat?: boolean;
  eligibilityCheck?: (task: SwarmTask) => {
    allowed: boolean;
    resolvedModel?: string;
    cascade?: CascadeHop[];
  };
}

export interface TaskStatusPatch {
  status: TaskStatus;
  runnerId?: string;
  /** `null` clears the column: a discarded branch has no name to report. */
  branchName?: string | null;
  prUrl?: string;
  issueUrls?: string[];
  /** Settles the row's title when the run's deliverable names it better than the dispatch did. */
  title?: string;
  output?: string;
  error?: string;
  durationMs?: number;
  numTurns?: number;
  totalTokens?: number;
  thinkingTokens?: number;
}

export interface TaskListFilters {
  status?: TaskStatus;
  statuses?: TaskStatus[];
  scheduleMode?: ScheduleMode;
  q?: string;
  taskNumber?: number;
}

export interface TaskListOptions extends TaskListFilters {
  limit?: number;
  offset?: number;
}

export type BacklogScope = 'active' | 'finished';

export interface BacklogListOptions {
  status?: BacklogStatus;
  scope?: BacklogScope;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface CreateBacklogTaskInput {
  id?: string;
  taskNumber?: number;
  title: string;
  prompt: string;
  repositoryId: string;
  cascade?: readonly CascadeHop[];
  autoCreatePr?: boolean;
  maxAttempts?: number;
  githubIssueNumber?: number;
  githubIssueUrl?: string;
  blockedBy?: readonly number[];
}

interface BacklogTaskPatch {
  title: string;
  prompt: string;
  repositoryId: string;
  cascade: CascadeHop[];
  autoCreatePr: boolean;
  status: BacklogStatus;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  swarmTaskId: string | null;
  githubIssueNumber: number | null;
  githubIssueUrl: string | null;
  blockedBy: number[];
}

export type UpdateBacklogTaskPatch = Partial<BacklogTaskPatch>;

export interface CreateRoutineTaskInput {
  id?: string;
  taskNumber?: number;
  title: string;
  prompt: string;
  repositoryIds?: readonly string[];
  /** Legacy single-target form; folded into `repositoryIds` when that list is absent. */
  repositoryId?: string;
  repoStrategy?: RoutineRepoStrategy;
  repoCursor?: number;
  cascade?: readonly CascadeHop[];
  autoCreatePr?: boolean;
  prPolicy?: PrPolicy | null;
  prMode?: RoutinePrMode;
  enabled?: boolean;
  triggerBeforeResetHours?: number | null;
  triggerMode?: RoutineTriggerMode;
  minHeadroomPercent?: number | null;
}

interface RoutineTaskPatch {
  title: string;
  prompt: string;
  repositoryId: string;
  repositoryIds: string[];
  repoStrategy: RoutineRepoStrategy;
  repoCursor: number;
  cascade: CascadeHop[];
  autoCreatePr: boolean;
  prPolicy: PrPolicy | null;
  prMode: RoutinePrMode;
  enabled: boolean;
  triggerBeforeResetHours: number | null;
  triggerMode: RoutineTriggerMode;
  minHeadroomPercent: number | null;
  lastTriggeredResetTime: string | null;
  lastTriggeredCycles: Record<string, string>;
  lastTaskId: string | null;
}

export interface RoutineAuditRunRow {
  originId: string | null;
  status: TaskStatus;
  durationMs: number;
  totalTokens: number | null;
  prUrl?: string | null;
}

export type UpdateRoutineTaskPatch = Partial<RoutineTaskPatch>;
