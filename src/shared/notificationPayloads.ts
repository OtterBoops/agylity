// The payloads the embed builders render, kept free of config and process imports: the dashboard
// reuses the builders for its live preview, and anything server-only here would drag `node:` and
// zod across the client boundary. `src/notify/types.ts` re-exports all three.

import type { QuotaSnapshot } from './contracts.js';
import type { NotificationKind } from './notificationKinds.js';

export type QuotaAlert = {
  pool: QuotaSnapshot;
  milestoneHours: number;
  remainingPercentage: number;
  triggeredAt: string;
};

export type DispatchStep =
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
