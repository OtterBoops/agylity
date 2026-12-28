import type * as preact from 'preact';

import type { PoolGroup, ReasoningEffort } from '../../src/shared/models.ts';

// One declaration per wire payload lives in src/shared/contracts.ts; the dashboard re-exports them
// so a field change reaches both sides at once instead of drifting between two copies.
export type {
  AlertEvent,
  AlertEventPage,
  BacklogStatus,
  BacklogTaskRecord,
  BurnSample,
  CascadeHop,
  DeliveryChannelResult,
  DispatchForecast,
  EarlyResetNotice,
  ForecastActiveRun,
  ForecastLiveDetails,
  ForecastNextAction,
  ForecastTierGate,
  ForecastTierStatus,
  ForecastWindow,
  EarlyResetPool,
  LogEntry,
  LogLevel,
  NotificationDestination,
  NotificationDestinationType,
  ProbeSource,
  PrPolicy,
  QuotaBucket,
  QuotaBurnProjection,
  QuotaHistoryPool,
  QuotaHistoryReset,
  QuotaHistoryResponse,
  QuotaHistoryTask,
  QuotaSnapshot,
  RoutineAuditAction,
  RoutineAuditApplyResult,
  RoutineAuditCategory,
  RoutineAuditFinding,
  RoutineAuditReport,
  RoutineAuditRepoOverlap,
  RoutineAuditResponse,
  RoutineAuditRoutinePatch,
  RoutineAuditRoutineStats,
  RoutineAuditSeverity,
  RoutineAuditStats,
  RoutineEligibilityState,
  RoutineEligibilityStatus,
  RoutinePrMode,
  RoutineRepoStrategy,
  RoutineTaskRecord,
  RoutineTriggerMode,
  RunnerExtensionKind,
  RunnerExtensionRecord,
  RunnerRegistrationTokenResult,
  RunnerSystemInfo,
  RunnersResponse,
  ScheduleMode,
  SentryAlertState,
  SentryPoolState,
  SwarmRunnerRecord,
  SwarmTask,
  TaskStatus,
  TaskTier,
  TrackedPrCiState,
  TrackedPrMergeable,
  TrackedPrRecord,
  TrackedPrState,
} from '../../src/shared/contracts.ts';

export type { PoolGroup, ReasoningEffort };

declare module 'preact' {
  namespace JSX {
    interface IntrinsicAttributes {
      path?: string;
      default?: boolean;
    }
  }
}

declare module 'preact-router/match' {
  export interface LinkProps extends preact.JSX.HTMLAttributes<HTMLAnchorElement> {
    href?: string;
    activeClassName?: string;
    children?: preact.ComponentChildren;
  }
  export function Link(props: LinkProps & { href?: string }): preact.VNode;
}

export interface ConfigData {
  resolved: Record<string, any>;
  overrides: Record<string, any>;
  secretsMeta?: Record<string, { isSet: boolean }>;
  /** Destination id -> secret field -> presence, since secrets arrive masked per instance. */
  destinationsMeta?: Record<string, Record<string, { isSet: boolean }>>;
  sources?: Record<string, 'override' | 'env' | 'default'>;
}

export interface ModelCatalogEntry {
  id: string;
  label: string;
  poolGroup: PoolGroup;
  defaultEffort: ReasoningEffort;
  supportedEfforts: ReasoningEffort[];
  effectiveHeadroomPercent: number | null;
  weeklyRemainingPercent: number | null;
  shortTermRemainingPercent: number | null;
  resetTime: string | null;
  hoursUntilReset: number | null;
  belowSafetyFloor: boolean;
}

export interface RepositoryConfig {
  id: string;
  name: string;
  path: string;
  cloneUrl?: string;
  defaultBranch?: string;
}
