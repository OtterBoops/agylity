import type http from 'node:http';
import type { z } from 'zod';
import type { WebServerOptions } from './types.js';
import {
  handleGetQuota,
  handleQuotaHistory,
  handleGetSummary,
  handleGetAlerts,
  handleDismissAlerts,
} from './controllers/quota.js';
import { handleAlertEvents } from './controllers/alerts.js';
import {
  handleCoordinatorQuench,
  handleDispatchEligibility,
  handleDispatchForecast,
} from './controllers/eligibility.js';
import { handleGetLogs } from './controllers/logs.js';
import { handleConfigEndpoint, handleDeleteConfigOverride } from './controllers/config.js';
import { handleTestNotify } from './controllers/notify.js';
import {
  handlePostDispatch,
  handleGetModels,
  handleGetTasks,
  handleGetTaskById,
  handleTaskCancel,
  handleTaskRetry,
} from './controllers/dispatchTasks.js';
import {
  handlePollTasks,
  handleRunnerHeartbeat,
  handleTaskStatus,
  handleGetRunners,
  handleCreateRegistrationToken,
  handleRegisterRunner,
  handleManageRunnerById,
} from './controllers/dispatchRunners.js';
import {
  handleBacklogTasks,
  handleBacklogRun,
  handleBacklogTaskById,
  handleBulkBacklogTasks,
  handleClearFinishedBacklog,
  handleImportGithubIssue,
  handleSyncGithubBacklog,
} from './controllers/backlog.js';
import { handleRoutineTasks, handleRoutineTaskById } from './controllers/routines.js';
import { handleRoutineAudit, handleRoutineAuditApply } from './controllers/routineAudit.js';
import {
  handleGetRunnerExtensionsBundle,
  handleRunnerExtensionById,
  handleRunnerExtensions,
} from './controllers/extensions.js';
import { handleGetTrackedPrs, handleRefreshTrackedPrs } from './controllers/trackedPrs.js';
import { methodNotAllowed, sendJson } from './http.js';
import { handleHealth } from './controllers/health.js';
import { buildOpenApiDocument } from './openapi.js';
import { AGYLITY_VERSION } from '../version.js';
import { ErrorResponseSchema } from './schemas/common.js';
import {
  AlertDismissResponseSchema,
  AlertEventPageSchema,
  AlertEventsClearResponseSchema,
  AlertEventsQuerySchema,
  QuotaHistoryQuerySchema,
  QuotaHistoryResponseSchema,
  QuotaResponseSchema,
  SentryAlertStateSchema,
  SummaryResponseSchema,
} from './schemas/quota.js';
import {
  ConfigDeleteResponseSchema,
  ConfigUpdateRequestSchema,
  ConfigUpdateResponseSchema,
  ConfigViewSchema,
} from './schemas/config.js';
import {
  CoordinatorQuenchRequestSchema,
  CoordinatorQuenchResponseSchema,
  DispatchEligibilityQuerySchema,
  DispatchEligibilitySchema,
  DispatchForecastSchema,
  HealthResponseSchema,
  LogsQuerySchema,
  LogsResponseSchema,
  NotifyTestErrorResponseSchema,
  NotifyTestRequestSchema,
  NotifyTestResponseSchema,
  OpenApiDocumentSchema,
} from './schemas/misc.js';
import {
  DispatchRequestSchema,
  DispatchResponseSchema,
  ModelCatalogSchema,
  PollRequestSchema,
  PollResponseSchema,
  RegistrationTokenRequestSchema,
  RegistrationTokenResponseSchema,
  RunnerHeartbeatRequestSchema,
  RunnerHeartbeatResponseSchema,
  RunnerPatchRequestSchema,
  RunnerPatchResponseSchema,
  RunnerRegisterRequestSchema,
  RunnerRegisterResponseSchema,
  RunnerRevokeResponseSchema,
  RunnersResponseSchema,
  TaskConflictResponseSchema,
  TaskDeleteResponseSchema,
  TaskDetailResponseSchema,
  TaskListQuerySchema,
  TaskListResponseSchema,
  TaskMutationResponseSchema,
  TaskStatusRequestSchema,
} from './schemas/dispatch.js';
import {
  BacklogBulkRequestSchema,
  BacklogBulkResponseSchema,
  BacklogClearFinishedResponseSchema,
  BacklogCreateRequestSchema,
  BacklogDeleteResponseSchema,
  BacklogImportIssueConflictResponseSchema,
  BacklogImportIssueRequestSchema,
  BacklogImportIssueResponseSchema,
  BacklogListQuerySchema,
  BacklogListResponseSchema,
  BacklogPatchRequestSchema,
  BacklogRunRequestSchema,
  BacklogRunResponseSchema,
  BacklogSyncRequestSchema,
  BacklogSyncResponseSchema,
  BacklogTaskSchema,
  DispatchResultSchema,
} from './schemas/backlog.js';
import {
  RoutineAuditApplyRequestSchema,
  RoutineAuditApplyResponseSchema,
  RoutineAuditDeleteQuerySchema,
  RoutineAuditRequestSchema,
  RoutineAuditResponseSchema,
  RoutineCreateRequestSchema,
  RoutineDeleteResponseSchema,
  RoutineListResponseSchema,
  RoutinePatchRequestSchema,
  RoutineTaskSchema,
  RoutineTriggerResponseSchema,
} from './schemas/routines.js';
import {
  TrackedPrListQuerySchema,
  TrackedPrListResponseSchema,
  TrackedPrRefreshResponseSchema,
} from './schemas/trackedPrs.js';
import {
  RunnerExtensionCreateRequestSchema,
  RunnerExtensionDeleteResponseSchema,
  RunnerExtensionListQuerySchema,
  RunnerExtensionListResponseSchema,
  RunnerExtensionPatchRequestSchema,
  RunnerExtensionsBundleSchema,
  RunnerExtensionSchema,
} from './schemas/extensions.js';

export type RouteAuth = 'public' | 'bearer' | 'runner';

export interface RouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  options: WebServerOptions;
  url: URL;
  pathname: string;
  method: string;
  params: Record<string, string>;
  authRequired?: boolean;
  shutdownSignal?: AbortSignal;
}

/** Documents the wire shape; handlers keep their own parsing, so nothing here enforces. */
export interface RouteOperation {
  request?: { body?: z.ZodType; query?: z.ZodType; bodyOptional?: boolean };
  responses: Readonly<Record<number, z.ZodType>>;
}

export interface RouteSpec {
  path: string;
  methods: readonly string[];
  auth: RouteAuth;
  summary: string;
  operations: Readonly<Record<string, RouteOperation>>;
  invoke: (ctx: RouteContext) => void | Promise<void>;
}

export const ROUTES: readonly RouteSpec[] = [
  {
    path: '/api/health',
    methods: ['GET'],
    auth: 'public',
    summary: 'Liveness, auth requirement and build provenance.',
    operations: {
      GET: { responses: { 200: HealthResponseSchema } },
    },
    invoke: ({ res, options, method, authRequired }) =>
      handleHealth(res, options, method, Boolean(authRequired)),
  },
  {
    path: '/api/openapi.json',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'This document, generated from the route registry.',
    operations: {
      GET: { responses: { 200: OpenApiDocumentSchema } },
    },
    invoke: ({ res, method }) => {
      if (method !== 'GET') {
        return methodNotAllowed(res);
      }
      return sendJson(res, 200, buildOpenApiDocument(ROUTES, AGYLITY_VERSION));
    },
  },
  {
    path: '/api/quota',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Current quota pools and credit balances.',
    operations: {
      GET: { responses: { 200: QuotaResponseSchema, 500: ErrorResponseSchema } },
    },
    invoke: ({ req, res, options, method }) => handleGetQuota(req, res, options, method),
  },
  {
    path: '/api/quota/history',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Historical quota burn samples, reset markers, and recent task runs.',
    operations: {
      GET: {
        request: { query: QuotaHistoryQuerySchema },
        responses: { 200: QuotaHistoryResponseSchema },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleQuotaHistory(req, res, options, url, method),
  },
  {
    path: '/api/summary',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Headroom percentage per pool group plus the cached agy version.',
    operations: {
      GET: { responses: { 200: SummaryResponseSchema } },
    },
    invoke: ({ req, res, options, method }) => handleGetSummary(req, res, options, method),
  },
  {
    path: '/api/alerts',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Active sentry alerts.',
    operations: {
      GET: { responses: { 200: SentryAlertStateSchema } },
    },
    invoke: ({ req, res, options, method }) => handleGetAlerts(req, res, options, method),
  },
  {
    path: '/api/alerts/early-reset/dismiss',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Dismiss the early-reset notice.',
    operations: {
      POST: {
        responses: {
          200: AlertDismissResponseSchema,
          500: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleDismissAlerts(req, res, options, method),
  },
  {
    path: '/api/alerts/events',
    methods: ['GET', 'DELETE'],
    auth: 'bearer',
    summary: 'Keyset-paginated alert history, or clear history.',
    operations: {
      GET: {
        request: { query: AlertEventsQuerySchema },
        responses: {
          200: AlertEventPageSchema,
          500: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
      DELETE: {
        responses: {
          200: AlertEventsClearResponseSchema,
          500: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleAlertEvents(req, res, options, url, method),
  },
  {
    path: '/api/logs',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Recent log lines, filtered by level and cursor.',
    operations: {
      GET: {
        request: { query: LogsQuerySchema },
        responses: { 200: LogsResponseSchema },
      },
    },
    invoke: ({ req, res, options, url, method }) => handleGetLogs(req, res, options, url, method),
  },
  {
    path: '/api/config',
    methods: ['GET', 'POST'],
    auth: 'bearer',
    summary: 'Resolved configuration, or a validated override write.',
    operations: {
      GET: { responses: { 200: ConfigViewSchema } },
      POST: {
        request: { body: ConfigUpdateRequestSchema },
        responses: { 200: ConfigUpdateResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) => handleConfigEndpoint(req, res, options, method),
  },
  {
    path: '/api/config/{key}',
    methods: ['DELETE'],
    auth: 'bearer',
    summary: 'Clear one stored override.',
    operations: {
      DELETE: {
        responses: { 200: ConfigDeleteResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleDeleteConfigOverride(req, res, options, pathname, method),
  },
  {
    path: '/api/notify/test',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Send a test notification to one destination.',
    operations: {
      POST: {
        request: { body: NotifyTestRequestSchema },
        responses: {
          200: NotifyTestResponseSchema,
          400: NotifyTestResponseSchema,
          500: NotifyTestErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleTestNotify(req, res, options, method),
  },
  {
    path: '/api/dispatch',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Queue a task.',
    operations: {
      POST: {
        request: { body: DispatchRequestSchema },
        responses: {
          200: DispatchResponseSchema,
          400: DispatchResponseSchema,
          409: DispatchResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handlePostDispatch(req, res, options, method),
  },
  {
    path: '/api/models',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'The model catalog with effort variants.',
    operations: {
      GET: { responses: { 200: ModelCatalogSchema } },
    },
    invoke: ({ req, res, options, method }) => handleGetModels(req, res, options, method),
  },
  {
    path: '/api/dispatch/eligibility',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Whether a dispatch would clear the safety floor.',
    operations: {
      GET: {
        request: { query: DispatchEligibilityQuerySchema },
        responses: {
          200: DispatchEligibilitySchema,
          500: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleDispatchEligibility(req, res, options, url, method),
  },
  {
    path: '/api/dispatch/forecast',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Pool-aware swarm forecast and per-tier gate statuses.',
    operations: {
      GET: {
        responses: {
          200: DispatchForecastSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleDispatchForecast(req, res, options, method),
  },
  {
    path: '/api/coordinator/quench',
    methods: ['POST', 'DELETE'],
    auth: 'bearer',
    summary: 'Pause autonomous scheduling for a duration, or clear the quench and re-evaluate.',
    operations: {
      POST: {
        request: { body: CoordinatorQuenchRequestSchema, bodyOptional: true },
        responses: {
          200: CoordinatorQuenchResponseSchema,
          400: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
      DELETE: {
        responses: {
          200: CoordinatorQuenchResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleCoordinatorQuench(req, res, options, method),
  },
  {
    path: '/api/tasks',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Task list, filtered and paginated.',
    operations: {
      GET: {
        request: { query: TaskListQuerySchema },
        responses: { 200: TaskListResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, url, method }) => handleGetTasks(req, res, options, url, method),
  },
  {
    path: '/api/tasks/poll',
    methods: ['POST'],
    auth: 'runner',
    summary: 'Runner long-poll that leases the next task.',
    operations: {
      POST: {
        request: { body: PollRequestSchema, bodyOptional: true },
        responses: { 200: PollResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method, shutdownSignal }) =>
      handlePollTasks(req, res, options, method, shutdownSignal),
  },
  {
    path: '/api/runners/heartbeat',
    methods: ['POST'],
    auth: 'runner',
    summary: 'Runner heartbeat carrying the live output tail.',
    operations: {
      POST: {
        request: { body: RunnerHeartbeatRequestSchema, bodyOptional: true },
        responses: {
          200: RunnerHeartbeatResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: RunnerHeartbeatResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleRunnerHeartbeat(req, res, options, method),
  },
  {
    path: '/api/tasks/{id}/status',
    methods: ['POST'],
    auth: 'runner',
    summary: 'Runner status report for the task it leased.',
    operations: {
      POST: {
        request: { body: TaskStatusRequestSchema },
        responses: {
          200: TaskMutationResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: TaskConflictResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleTaskStatus(req, res, options, pathname, method),
  },
  {
    path: '/api/tasks/{id}/cancel',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Abort a task.',
    operations: {
      POST: {
        responses: {
          200: TaskMutationResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: TaskConflictResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleTaskCancel(req, res, options, pathname, method),
  },
  {
    path: '/api/tasks/{id}/retry',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Queue another run of a finished task.',
    operations: {
      POST: {
        responses: {
          200: DispatchResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: TaskConflictResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleTaskRetry(req, res, options, pathname, method),
  },
  {
    path: '/api/tasks/{id}',
    methods: ['GET', 'DELETE'],
    auth: 'bearer',
    summary: 'One task, including its output and a change fingerprint, or delete a finished task.',
    operations: {
      GET: {
        responses: { 200: TaskDetailResponseSchema, 404: ErrorResponseSchema },
      },
      DELETE: {
        responses: {
          200: TaskDeleteResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleGetTaskById(req, res, options, pathname, method),
  },
  {
    path: '/api/backlog/sync-github',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Import labelled GitHub issues as backlog items.',
    operations: {
      POST: {
        request: { body: BacklogSyncRequestSchema },
        responses: { 200: BacklogSyncResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) => handleSyncGithubBacklog(req, res, options, method),
  },
  {
    path: '/api/backlog/import-issue',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Import a single open GitHub issue into the backlog.',
    operations: {
      POST: {
        request: { body: BacklogImportIssueRequestSchema },
        responses: {
          201: BacklogImportIssueResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: BacklogImportIssueConflictResponseSchema,
          502: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleImportGithubIssue(req, res, options, method),
  },
  {
    path: '/api/backlog/run',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Arm or stop draining staged backlog items when auto-dispatch is off.',
    operations: {
      POST: {
        request: { body: BacklogRunRequestSchema },
        responses: { 200: BacklogRunResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) => handleBacklogRun(req, res, options, method),
  },
  {
    path: '/api/backlog/bulk',
    methods: ['POST', 'PATCH'],
    auth: 'bearer',
    summary: 'Bulk pause, resume or delete backlog items.',
    operations: {
      POST: {
        request: { body: BacklogBulkRequestSchema },
        responses: { 200: BacklogBulkResponseSchema, 400: ErrorResponseSchema },
      },
      PATCH: {
        request: { body: BacklogBulkRequestSchema },
        responses: { 200: BacklogBulkResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) => handleBulkBacklogTasks(req, res, options, method),
  },
  {
    // Registered before /api/backlog/{id}, which would otherwise capture the literal segment.
    path: '/api/backlog/finished',
    methods: ['DELETE'],
    auth: 'bearer',
    summary: 'Delete every finished backlog row.',
    operations: {
      DELETE: { responses: { 200: BacklogClearFinishedResponseSchema } },
    },
    invoke: ({ req, res, options, method }) =>
      handleClearFinishedBacklog(req, res, options, method),
  },
  {
    path: '/api/backlog',
    methods: ['GET', 'POST'],
    auth: 'bearer',
    summary: 'Backlog list, or a new backlog item.',
    operations: {
      GET: {
        request: { query: BacklogListQuerySchema },
        responses: { 200: BacklogListResponseSchema, 400: ErrorResponseSchema },
      },
      POST: {
        request: { body: BacklogCreateRequestSchema },
        responses: { 201: BacklogTaskSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleBacklogTasks(req, res, options, url, method),
  },
  {
    path: '/api/backlog/{id}/dispatch',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Queue a run for a backlog item.',
    operations: {
      POST: {
        responses: {
          200: DispatchResultSchema,
          400: DispatchResultSchema,
          404: ErrorResponseSchema,
          409: DispatchResultSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleBacklogTaskById(req, res, options, pathname, method),
  },
  {
    path: '/api/backlog/{id}',
    methods: ['GET', 'PATCH', 'DELETE'],
    auth: 'bearer',
    summary: 'One backlog item: read, edit or delete.',
    operations: {
      GET: {
        responses: { 200: BacklogTaskSchema, 404: ErrorResponseSchema },
      },
      PATCH: {
        request: { body: BacklogPatchRequestSchema },
        responses: {
          200: BacklogTaskSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
      DELETE: {
        responses: {
          200: BacklogDeleteResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleBacklogTaskById(req, res, options, pathname, method),
  },
  {
    path: '/api/routines',
    methods: ['GET', 'POST'],
    auth: 'bearer',
    summary: 'Routine templates, or a new routine.',
    operations: {
      GET: { responses: { 200: RoutineListResponseSchema } },
      POST: {
        request: { body: RoutineCreateRequestSchema },
        responses: { 201: RoutineTaskSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleRoutineTasks(req, res, options, url, method),
  },
  {
    // Registered before /api/routines/{id}, which would otherwise capture the literal segment.
    path: '/api/routines/audit',
    methods: ['GET', 'POST', 'DELETE'],
    auth: 'bearer',
    summary: 'Deterministic routine stats, the persisted audit report, or a fresh on-demand audit.',
    operations: {
      GET: { responses: { 200: RoutineAuditResponseSchema } },
      DELETE: {
        request: { query: RoutineAuditDeleteQuerySchema },
        responses: { 200: RoutineAuditResponseSchema },
      },
      POST: {
        request: { body: RoutineAuditRequestSchema, bodyOptional: true },
        responses: {
          200: RoutineAuditResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
          502: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, url, method, shutdownSignal }) =>
      handleRoutineAudit(req, res, options, method, url, shutdownSignal),
  },
  {
    path: '/api/routines/audit/apply',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Apply a previewed routine audit action.',
    operations: {
      POST: {
        request: { body: RoutineAuditApplyRequestSchema },
        responses: {
          200: RoutineAuditApplyResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleRoutineAuditApply(req, res, options, method),
  },
  {
    path: '/api/routines/{id}/dispatch',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Queue a routine run now.',
    operations: {
      POST: {
        responses: {
          200: RoutineTriggerResponseSchema,
          400: RoutineTriggerResponseSchema,
          404: ErrorResponseSchema,
          409: RoutineTriggerResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleRoutineTaskById(req, res, options, pathname, method),
  },
  {
    path: '/api/tracked-prs/refresh',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Poll open tracked pull requests against GitHub immediately.',
    operations: {
      POST: {
        responses: { 200: TrackedPrRefreshResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) => handleRefreshTrackedPrs(req, res, options, method),
  },
  {
    path: '/api/tracked-prs',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Tracked pull requests and their latest polled GitHub state.',
    operations: {
      GET: {
        request: { query: TrackedPrListQuerySchema },
        responses: { 200: TrackedPrListResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleGetTrackedPrs(req, res, options, url, method),
  },
  {
    path: '/api/routines/{id}',
    methods: ['GET', 'PATCH', 'DELETE'],
    auth: 'bearer',
    summary: 'One routine template: read, edit or delete.',
    operations: {
      GET: { responses: { 200: RoutineTaskSchema, 404: ErrorResponseSchema } },
      PATCH: {
        request: { body: RoutinePatchRequestSchema },
        responses: {
          200: RoutineTaskSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
      DELETE: {
        responses: { 200: RoutineDeleteResponseSchema, 404: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleRoutineTaskById(req, res, options, pathname, method),
  },
  {
    path: '/api/extensions',
    methods: ['GET', 'POST'],
    auth: 'bearer',
    summary: 'Coordinator-managed runner skills and rules.',
    operations: {
      GET: {
        request: { query: RunnerExtensionListQuerySchema },
        responses: { 200: RunnerExtensionListResponseSchema, 400: ErrorResponseSchema },
      },
      POST: {
        request: { body: RunnerExtensionCreateRequestSchema },
        responses: {
          201: RunnerExtensionSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, url, method }) =>
      handleRunnerExtensions(req, res, options, url, method),
  },
  {
    path: '/api/extensions/{id}',
    methods: ['PATCH', 'DELETE'],
    auth: 'bearer',
    summary: 'One runner extension: edit, toggle or delete.',
    operations: {
      PATCH: {
        request: { body: RunnerExtensionPatchRequestSchema },
        responses: {
          200: RunnerExtensionSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
      DELETE: {
        responses: { 200: RunnerExtensionDeleteResponseSchema, 404: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleRunnerExtensionById(req, res, options, pathname, method),
  },
  {
    path: '/api/runners/extensions',
    methods: ['GET'],
    auth: 'runner',
    summary: 'Enabled runner extensions bundle for hash-gated runner sync.',
    operations: {
      GET: {
        responses: { 200: RunnerExtensionsBundleSchema, 401: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) =>
      handleGetRunnerExtensionsBundle(req, res, options, method),
  },
  {
    path: '/api/runners/registration-token',
    methods: ['POST'],
    auth: 'bearer',
    summary: 'Mint a one-time runner registration token.',
    operations: {
      POST: {
        request: { body: RegistrationTokenRequestSchema, bodyOptional: true },
        responses: { 200: RegistrationTokenResponseSchema, 400: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, method }) =>
      handleCreateRegistrationToken(req, res, options, method),
  },
  {
    path: '/api/runners/register',
    methods: ['POST'],
    auth: 'runner',
    summary: 'Exchange a registration token for a runner credential.',
    operations: {
      POST: {
        request: { body: RunnerRegisterRequestSchema },
        responses: {
          200: RunnerRegisterResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    invoke: ({ req, res, options, method }) => handleRegisterRunner(req, res, options, method),
  },
  {
    path: '/api/runners',
    methods: ['GET'],
    auth: 'bearer',
    summary: 'Registered runners and their leases.',
    operations: {
      GET: { responses: { 200: RunnersResponseSchema } },
    },
    invoke: ({ req, res, options, method }) => handleGetRunners(req, res, options, method),
  },
  {
    path: '/api/runners/{id}',
    methods: ['PATCH', 'DELETE'],
    auth: 'bearer',
    summary: 'One runner: enable, disable or revoke.',
    operations: {
      PATCH: {
        request: { body: RunnerPatchRequestSchema },
        responses: {
          200: RunnerPatchResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
      DELETE: {
        responses: { 200: RunnerRevokeResponseSchema, 404: ErrorResponseSchema },
      },
    },
    invoke: ({ req, res, options, pathname, method }) =>
      handleManageRunnerById(req, res, options, pathname, method),
  },
];
