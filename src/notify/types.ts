import type { QuotaAlert, QuotaSnapshot } from '../sentry/models.js';
import { type ResolvedConfig } from '../config/types.js';
import type { DispatchStatusUpdate, InfoNotice } from '../shared/notificationPayloads.js';
import type {
  BacklogTaskRecord,
  DeliveryChannelResult,
  DispatchForecast,
  ForecastActiveRun,
  NotificationDestination,
} from '../shared/contracts.js';

export type { DispatchStatusUpdate, InfoNotice } from '../shared/notificationPayloads.js';
export type { QuotaAlert, QuotaSnapshot };
// Delivered-channel results are part of the alert-history payload the dashboard reads.
export type { DeliveryChannelResult };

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
  /** Updates interactive replies (such as a Discord slash-command modal) even when channel broadcasts are muted. */
  relayInteractionStatus?(status: DispatchStatusUpdate): Promise<void>;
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

export interface StatusSnapshot {
  forecast: DispatchForecast;
  activeRuns: ForecastActiveRun[];
  runnersOnline: number;
  runnersTotal: number;
}

export interface BacklogAddRequest {
  repositoryId: string;
  title?: string;
  prompt: string;
}

export interface BacklogAddResult {
  success: boolean;
  item?: BacklogTaskRecord;
  error?: string;
}

export interface TaskActionResult {
  success: boolean;
  taskId?: string;
  status?: string;
  error?: string;
}

export interface NotifierOptions {
  /** Overrides the adapter's default name; destination instances use `<type>:<id>`. */
  channelName?: string;
  /** Per-destination owner ping toggle passed directly from NotificationDestination. */
  pingOwner?: boolean;
  onDispatchRequested?: (req: DispatchRequest) => Promise<DispatchResult>;
  onContinueRequested?: (
    req: DispatchRequest & { taskId?: string; branchName?: string }
  ) => Promise<DispatchResult>;
  onQuotaRequested?: () => Promise<QuotaSnapshot[]>;
  onStatusRequested?: () => Promise<StatusSnapshot> | StatusSnapshot;
  onBacklogListRequested?: (limit?: number) => Promise<BacklogTaskRecord[]> | BacklogTaskRecord[];
  onBacklogAddRequested?: (req: BacklogAddRequest) => Promise<BacklogAddResult> | BacklogAddResult;
  onTaskAbortRequested?: (taskId: string) => Promise<TaskActionResult>;
  onTaskRetryRequested?: (taskId: string) => Promise<TaskActionResult>;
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
