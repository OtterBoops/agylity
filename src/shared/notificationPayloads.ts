// The payloads the embed builders render, kept free of config and process imports: the dashboard
// reuses the builders for its live preview, and anything server-only here would drag `node:` and
// zod across the client boundary.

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
  title?: string;
  tier?: 'immediate' | 'backlog' | 'routine';
  scheduleMode?: 'immediate' | 'pre_reset';
  repositoryName?: string;
  repositoryPath?: string;
  cloneUrl?: string;
  prompt?: string;
  branchName?: string;
  prUrl?: string;
  originIssueNumber?: number;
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
