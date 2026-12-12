import type { QuotaAlert, QuotaSnapshot } from '../sentry/models.js';
import { type ResolvedConfig } from '../config/types.js';
import type { DeliveryChannelResult, NotificationDestination } from '../shared/contracts.js';
import type { NotificationKind } from '../shared/notificationKinds.js';

export type { QuotaAlert, QuotaSnapshot };
// Delivered-channel results are part of the alert-history payload the dashboard reads.
export type { DeliveryChannelResult };
export type { NotificationKind };

type DispatchStep =
  'waking' | 'polling' | 'executing' | 'completed' | 'no_changes' | 'aborted' | 'failed';

export interface DispatchStatusUpdate {
  status?: DispatchStep;
  step?: DispatchStep | string;
  message?: string;
  /** The task's own title, so an embed names the run instead of repeating its id. */
  title?: string;
  tier?: 'immediate' | 'backlog' | 'routine';
  scheduleMode?: 'immediate' | 'pre_reset';
  repositoryName?: string;
  repositoryPath?: string;
  prompt?: string;
  branchName?: string;
  issueUrls?: string[];
  output?: string;
  error?: string;
  durationMs?: number;
  requestedBy?: string;
  timestamp?: string;
  details?: Record<string, unknown>;
  taskId?: string;
  model?: string;
  effort?: string;
  runnerName?: string;
  createdAt?: string;
}

export interface DispatchRequest {
  repositoryId: string;
  repositoryName?: string;
  repositoryPath?: string;
  cloneUrl?: string;
  prompt: string;
  requestedBy: string;
  requestedByUserId?: string;
  cascade?: { model: string; effort: 'low' | 'medium' | 'high' | 'xhigh' }[];
  runnerMode?: 'headless' | 'visible' | 'any';
  poolGroup?: string;
  requiredLabels?: string[];
  allowOverage?: boolean;
  pushBranch?: boolean;
}

export interface DispatchResult {
  success: boolean;
  branchName?: string;
  output?: string;
  error?: string;
  durationMs: number;
  taskId?: string;
  status?: string;
  code?: string;
}

export interface InfoNotice {
  kind: NotificationKind;
  title: string;
  message: string;
  path?: string;
  poolGroup?: string;
  poolName?: string;
  models?: string[];
  resetTime?: string;
  hoursUntilReset?: number;
  timestamp?: string;
}

export interface DeliveryOutcome {
  delivered: boolean;
  suppressed?: boolean;
  results: Record<string, DeliveryChannelResult>;
}

export interface Notifier {
  readonly channelName: string;
  /** Set on an instance adapter so composite logic can tell a Discord bot from a webhook. */
  readonly destinationType?: 'discord' | 'webhook';
  initialize(): Promise<void>;
  notifyQuotaAlert(alert: QuotaAlert): Promise<DeliveryOutcome>;
  notifyDispatchStatus(status: DispatchStatusUpdate): Promise<void>;
  notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome | void>;
  updateConfig?(newConfig: Partial<ResolvedConfig>): Promise<void>;
  shutdown(): Promise<void>;
  testNotification?(targetChannel?: string): Promise<{
    success: boolean;
    message: string;
    channel?: string;
    results?: Record<string, { success: boolean; message: string }>;
  }>;
}

export interface NotifierOptions {
  /** Overrides the adapter's default name; destination instances use `<type>:<id>`. */
  channelName?: string;
  onDispatchRequested?: (req: DispatchRequest) => Promise<DispatchResult>;
  onContinueRequested?: (
    req: DispatchRequest & { taskId?: string; branchName?: string }
  ) => Promise<DispatchResult>;
  onQuotaRequested?: () => Promise<QuotaSnapshot[]>;
  onOwnerDiscovered?: (ownerUserId: string) => void | Promise<void>;
}

/** What a composite needs to rebuild adapters when destinations change; the factory supplies it. */
export interface NotifierFactory {
  applyDestinationConfig(
    config: ResolvedConfig,
    destination: NotificationDestination
  ): ResolvedConfig;
  createNotifierForDestination(
    destination: NotificationDestination,
    config: ResolvedConfig,
    options?: NotifierOptions
  ): Promise<Notifier>;
  createNotifier(
    channelOrConfig: string | ResolvedConfig,
    configOrOptions?: ResolvedConfig | NotifierOptions,
    maybeOptions?: NotifierOptions
  ): Promise<Notifier>;
}
