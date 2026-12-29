import type { EventEmitter } from 'node:events';
import type { ConfigStore } from '../config/store.js';
import type { ResolvedConfig } from '../config/types.js';
import type { Logger } from '../logs/logger.js';
import type { DispatchStatusUpdate, InfoNotice } from '../notify/types.js';
import type { QuotaSnapshot } from '../sentry/models.js';
import type { SentryStateManager } from '../sentry/state.js';
import type { createBurnKickTracker } from './burnKick.js';
import type { removeIssueLabel } from './githubIssues.js';
import type { AgyModelCatalogEntry, ModelEligibilityResult, ScheduleMode } from './models.js';
import type { SwarmTask, TaskQueue } from './queue.js';

// A queued backlog task that no runner claims in this window returns to its origin, so a pool dip or
// an offline runner cannot wedge the tier behind a run nothing will ever pick up.
export const BACKLOG_QUEUE_TTL_MS = 2 * 60 * 60 * 1000;

// A live row stacks another run behind it; the claim path runs one at a time per origin and repository.
export const BACKLOG_DISPATCHABLE_STATUSES: ReadonlySet<string> = new Set<string>([
  'pending',
  'failed',
  'dispatched',
]);

export const MAX_POLL_TIMEOUT_MS = 30_000;

// A client-supplied long-poll duration reaches setTimeout, so it must land in a finite 0..MAX window.
export const clampPollTimeoutMs = (requested: unknown): number => {
  const value = typeof requested === 'number' ? requested : 0;
  if (Number.isNaN(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), MAX_POLL_TIMEOUT_MS);
};

export interface CoordinatorState {
  latestSnapshots: QuotaSnapshot[];
  lastSnapshotAt: number;
  lastManualDispatchAt: number;
  autonomyQuenchUntil: number;
  backlogRunArmed: boolean;
  routineNoDeadlineLogged: Set<string>;
  wedgedQueuedClaims: Set<string>;
  retryInFlight: Set<string>;
}

export const createCoordinatorState = (): CoordinatorState => ({
  latestSnapshots: [],
  lastSnapshotAt: 0,
  lastManualDispatchAt: 0,
  autonomyQuenchUntil: 0,
  backlogRunArmed: false,
  routineNoDeadlineLogged: new Set<string>(),
  wedgedQueuedClaims: new Set<string>(),
  retryInFlight: new Set<string>(),
});

export interface CoordinatorCore {
  configStore: ConfigStore;
  queue: TaskQueue;
  sentryState?: SentryStateManager;
  log: Logger;
  bus: EventEmitter;
  burnKick: ReturnType<typeof createBurnKickTracker>;
  state: CoordinatorState;
  retryInFlight: Set<string>;
  issueLabelRemover: typeof removeIssueLabel;
  getActivePools(): QuotaSnapshot[];
  resolveDispatchModel(model: string | undefined, configuredDefault: string): string;
  activeModelCatalog(): readonly AgyModelCatalogEntry[];
  getAutonomyQuench(nowMs?: number): { quenched: boolean; remainingMs: number };
  setLastManualDispatchAt(timestampMs: number): void;
  isBacklogRunArmed(): boolean;
  disarmBacklogRun(): void;
  evaluateEligibility(params: {
    model?: string;
    scheduleMode?: ScheduleMode;
    allowOverage?: boolean;
  }): ModelEligibilityResult;
  triggerEligibleRoutines(snapshots: QuotaSnapshot[]): Promise<SwarmTask[]>;
  reconcileBacklogOrigins(): number;
  notifyBestEffort(update: DispatchStatusUpdate): Promise<void>;
  notifyInfoBestEffort(notice: InfoNotice): Promise<void>;
}

interface RepositoryTarget {
  repositoryName: string;
  repositoryPath: string;
  cloneUrl: string | undefined;
  defaultBranch: string;
}

/** An unconfigured id becomes a path segment under `/repos`, so it may never carry a separator or a dot-only form. */
export const isAddressableRepositoryId = (repositoryId: string): boolean => {
  const id = repositoryId.trim();
  return !/[\\/]/.test(id) && !id.startsWith('.') && id !== '' && !id.includes('..');
};

export const findConfiguredRepository = (resolved: ResolvedConfig, repositoryId: string) => {
  const key = repositoryId.toLowerCase();
  return resolved.repositories.find(
    (repo) => repo.id.toLowerCase() === key || repo.name.toLowerCase() === key
  );
};

/** The spawn/enqueue identity of a repository: its configuration when present, path defaults otherwise. */
export const repositoryTarget = (
  resolved: ResolvedConfig,
  repositoryId: string
): RepositoryTarget => {
  const repo = findConfiguredRepository(resolved, repositoryId);
  if (!repo) {
    const sanitized = repositoryId.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '');
    if (!isAddressableRepositoryId(repositoryId) || !sanitized) {
      throw new Error(
        `repositoryId ${JSON.stringify(repositoryId)} must be a configured repository or a plain slug`
      );
    }
    return {
      repositoryName: repositoryId,
      repositoryPath: `/repos/${sanitized}`,
      cloneUrl: undefined,
      defaultBranch: 'main',
    };
  }
  return {
    repositoryName: repo.name || repositoryId,
    repositoryPath: repo.path,
    cloneUrl: repo.cloneUrl,
    defaultBranch: repo.defaultBranch || 'main',
  };
};

export const preResetExpiry = (pool: QuotaSnapshot | undefined): string | undefined => {
  if (!pool?.resetTime) return undefined;
  return Number.isNaN(Date.parse(pool.resetTime)) ? undefined : pool.resetTime;
};

export const onResetExpiry = (pool: QuotaSnapshot | undefined): string => {
  return preResetExpiry(pool) ?? new Date(Date.now() + BACKLOG_QUEUE_TTL_MS).toISOString();
};
