import type { ConfigStore } from '../config/store.js';
import type { QuotaClient } from '../sentry/models.js';
import type { SentryStateManager } from '../sentry/state.js';
import type { LogBuffer } from '../logs/buffer.js';
import type { Logger } from '../logs/logger.js';
import type { Notifier } from '../notify/types.js';
import type { Coordinator } from '../coordinator/coordinator.js';
import type { ModelCatalogProvider } from '../coordinator/catalog.js';
import type { AgyUpdaterLike } from '../agy/updater.js';
import type { PrPollResult } from '../coordinator/prPoller.js';
import type { RoutineAuditRunner } from '../coordinator/routineAudit.js';

export interface WebServerOptions {
  host?: string;
  port?: number;
  configStore: ConfigStore;
  quotaClient?: QuotaClient;
  sentryState?: SentryStateManager;
  logBuffer?: LogBuffer;
  notifier?: Notifier;
  coordinator?: Coordinator;
  modelCatalog?: ModelCatalogProvider;
  agyUpdater?: AgyUpdaterLike;
  refreshTrackedPrs?: () => Promise<PrPollResult>;
  routineAuditRunner?: RoutineAuditRunner;
  logger?: Logger;
}

export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};
