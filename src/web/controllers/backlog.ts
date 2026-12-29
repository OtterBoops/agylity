import type http from 'node:http';
import {
  sendJson,
  methodNotAllowed,
  readJsonBody,
  toFiniteNumberOrUndefined,
  safeDecodeSegment,
  dispatchRefusalStatus,
} from '../http.js';
import type { WebServerOptions } from '../types.js';
import { cascadeFromBody, configuredCascade, resolveCoordinator } from './dispatchShared.js';
import { defaultExecFileAsync } from '../../sentry/discovery.js';
import {
  describeError,
  getGithubIssue,
  listIssueRelations,
  listOpenIssues,
  type GithubIssue,
} from '../githubIssues.js';
import {
  BacklogStatusSchema,
  isTerminalTaskStatus,
  type BacklogStatus,
  type CascadeHop,
} from '../../coordinator/models.js';
import type { BacklogScope, BacklogTaskRecord } from '../../coordinator/queue.js';
import { FINISHED_BACKLOG_STATUS_VALUES } from '../../shared/contracts.js';
import {
  openBlockerNumbers,
  withRelationshipDirective,
  type IssueRelations,
} from '../../shared/relationships.js';
import { resolveGithubRepoSlug } from '../../shared/github.js';
import type { ConfigStore } from '../../config/store.js';
import type { Coordinator } from '../../coordinator/index.js';
import type { Logger } from '../../logs/logger.js';
import {
  isPlainJsonObject,
  rejectUnknownPatchKeys,
  validateTextFieldPatch,
} from './patchFields.js';

export const handleBacklogTasks = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  url: URL,
  method: string
): Promise<void> => {
  const coordinator = resolveCoordinator(options);

  if (method === 'GET') {
    const statusParam = url.searchParams.get('status');
    const parsedStatus = statusParam ? BacklogStatusSchema.safeParse(statusParam) : undefined;
    if (statusParam && !parsedStatus?.success) {
      return sendJson(res, 400, { error: `Unknown backlog status: ${statusParam}` });
    }

    const scopeParam = url.searchParams.get('scope');
    if (scopeParam !== null && scopeParam !== 'active' && scopeParam !== 'finished') {
      return sendJson(res, 400, { error: `Unknown backlog scope: ${scopeParam}` });
    }
    const scope: BacklogScope | undefined = scopeParam ?? undefined;

    const limit = Number(url.searchParams.get('limit'));
    if (url.searchParams.has('limit') && !(Number.isInteger(limit) && limit >= 1 && limit <= 500)) {
      return sendJson(res, 400, { error: 'limit must be an integer between 1 and 500' });
    }

    const offset = Number(url.searchParams.get('offset'));
    if (url.searchParams.has('offset') && !(Number.isInteger(offset) && offset >= 0)) {
      return sendJson(res, 400, { error: 'offset must be an integer greater than or equal to 0' });
    }

    const list = coordinator.queue.listBacklogTasks({
      status: parsedStatus?.success ? parsedStatus.data : undefined,
      scope,
      q: url.searchParams.get('q')?.trim() || undefined,
      limit: url.searchParams.has('limit') ? limit : undefined,
      offset: url.searchParams.has('offset') ? offset : undefined,
    });
    return sendJson(res, 200, list, {
      'Cache-Control': 'no-store',
      'X-Finished-Count': String(coordinator.queue.countBacklogTasks({ scope: 'finished' })),
      'X-Backlog-Run-Armed': coordinator.isBacklogRunArmed() ? '1' : '0',
    });
  }

  if (method === 'POST') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
    if (!parsed.ok) return;
    const payload: any = parsed.body;

    const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    const repositoryId =
      typeof payload?.repositoryId === 'string' ? payload.repositoryId.trim() : '';
    if (!title || !prompt || !repositoryId) {
      return sendJson(res, 400, {
        error: 'title, prompt, and repositoryId are required for backlog task',
      });
    }

    const cascadeParse = cascadeFromBody(payload.cascade, options);
    if (!cascadeParse.ok) {
      return sendJson(res, 400, { error: cascadeParse.error });
    }

    // A number that cannot be read is refused rather than rounded to 0, which sorts ahead of everything.
    const unreadableNumber = (value: unknown): boolean =>
      value !== undefined && value !== null && toFiniteNumberOrUndefined(value) === undefined;
    if (unreadableNumber(payload.priorityOrder) || unreadableNumber(payload.maxAttempts)) {
      return sendJson(res, 400, {
        error: 'priorityOrder and maxAttempts must be finite numbers when provided',
      });
    }

    const created = coordinator.queue.createBacklogTask({
      title,
      prompt,
      repositoryId,
      cascade: cascadeParse.cascade,
      autoCreatePr: payload.autoCreatePr !== false,
      priorityOrder: toFiniteNumberOrUndefined(payload.priorityOrder) ?? 0,
      maxAttempts: toFiniteNumberOrUndefined(payload.maxAttempts) ?? 2,
    });

    return sendJson(res, 201, created);
  }

  return methodNotAllowed(res);
};

export const handleClearFinishedBacklog = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): void => {
  if (method !== 'DELETE') return methodNotAllowed(res);

  const coordinator = resolveCoordinator(options);
  let deleted = 0;
  for (const row of coordinator.queue.listBacklogTasks({ scope: 'finished' })) {
    // A row that settled while a run is still live keeps its history until that run ends.
    if (hasInFlightRun(coordinator, row)) continue;
    if (coordinator.queue.deleteBacklogTask(row.id)) deleted += 1;
  }
  return sendJson(res, 200, { success: true, deleted });
};

export const handleBacklogTaskById = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  const match = /^\/api\/backlog\/([^/]+)(?:\/(dispatch))?$/.exec(pathname);
  const id = match?.[1] ? safeDecodeSegment(match[1]) : '';
  const action = match?.[2];
  if (!id) return sendJson(res, 400, { error: 'id is required' });

  const coordinator = resolveCoordinator(options);

  if (action === 'dispatch') {
    if (method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
    const task = coordinator.queue.getBacklogTask(id);
    if (!task) return sendJson(res, 404, { error: `Backlog task ${id} not found` });

    const resolved = options.configStore.resolveConfig();

    const dispatchRes = await coordinator.dispatch({
      repositoryId: task.repositoryId,
      prompt: task.prompt,
      title: task.title,
      tier: 'backlog',
      originId: task.id,
      originNumber: task.taskNumber,
      originTitle: task.title,
      cascade: task.cascade.length > 0 ? task.cascade : configuredCascade(options),
      autoCreatePr: task.autoCreatePr,
      prPolicy: resolved.prPolicy,
      scheduleMode: 'immediate',
      requestedBy: `backlog:${task.id}`,
    });

    if (dispatchRes.success && dispatchRes.taskId) {
      return sendJson(res, 200, dispatchRes);
    }

    if (!isTerminalBacklogStatus(task.status)) {
      coordinator.queue.updateBacklogTask(task.id, {
        lastError: dispatchRes.error || 'Dispatch refused',
      });
    }
    return sendJson(res, dispatchRefusalStatus(dispatchRes.code), dispatchRes);
  }

  if (method === 'GET') {
    const task = coordinator.queue.getBacklogTask(id);
    if (!task) return sendJson(res, 404, { error: `Backlog task ${id} not found` });
    return sendJson(res, 200, task, { 'Cache-Control': 'no-store' });
  }

  if (method === 'PATCH') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
    if (!parsed.ok) return;
    const patch: any = parsed.body;
    if (!isPlainJsonObject(patch)) {
      return sendJson(res, 400, { error: 'Request body must be a JSON object' });
    }

    // A row's lifecycle columns belong to the coordinator, never to a browser patch.
    const unknownError = rejectUnknownPatchKeys(patch, BACKLOG_PATCH_FIELDS);
    if (unknownError) return sendJson(res, 400, { error: unknownError });

    const textError = validateTextFieldPatch(patch);
    if (textError) return sendJson(res, 400, { error: textError });

    if ('cascade' in patch) {
      const cascadeParse = cascadeFromBody(patch.cascade, options);
      if (!cascadeParse.ok) return sendJson(res, 400, { error: cascadeParse.error });
      patch.cascade = cascadeParse.cascade;
    }

    if (
      ('priorityOrder' in patch && toFiniteNumberOrUndefined(patch.priorityOrder) === undefined) ||
      ('maxAttempts' in patch && toFiniteNumberOrUndefined(patch.maxAttempts) === undefined)
    ) {
      return sendJson(res, 400, {
        error: 'priorityOrder and maxAttempts must be finite numbers when provided',
      });
    }

    const updated = coordinator.queue.updateBacklogTask(id, patch);
    if (!updated) return sendJson(res, 404, { error: `Backlog task ${id} not found` });
    return sendJson(res, 200, updated);
  }

  if (method === 'DELETE') {
    const existing = coordinator.queue.getBacklogTask(id);
    if (!existing) return sendJson(res, 404, { error: `Backlog task ${id} not found` });
    if (hasInFlightRun(coordinator, existing)) {
      return sendJson(res, 409, {
        error: `Backlog task ${id} has an in-flight run and cannot be deleted`,
      });
    }
    const deleted = coordinator.queue.deleteBacklogTask(id);
    if (!deleted) return sendJson(res, 404, { error: `Backlog task ${id} not found` });
    return sendJson(res, 200, { success: true, deleted: true });
  }

  return methodNotAllowed(res);
};

const hasInFlightRun = (
  coordinator: ReturnType<typeof resolveCoordinator>,
  row: BacklogTaskRecord
): boolean => {
  if (row.status === 'dispatched') return true;
  // A paused row still owns its swarm task, so a live run keeps the row even when the status says otherwise.
  const liveRun = row.swarmTaskId ? coordinator.queue.getTask(row.swarmTaskId) : undefined;
  return Boolean(liveRun && !isTerminalTaskStatus(liveRun.status));
};

const findActiveIssueRow = (
  coordinator: ReturnType<typeof resolveCoordinator>,
  repositoryId: string,
  issueNumber: number
): BacklogTaskRecord | undefined =>
  coordinator.queue
    .listBacklogTasks()
    .find(
      (row) =>
        row.repositoryId === repositoryId &&
        row.githubIssueNumber === issueNumber &&
        !isTerminalBacklogStatus(row.status)
    );

const activeIssueRowExists = (
  coordinator: ReturnType<typeof resolveCoordinator>,
  repositoryId: string,
  issueNumber: number
): boolean => findActiveIssueRow(coordinator, repositoryId, issueNumber) !== undefined;

const readIssueRelations = async (
  fetchRelations: typeof listIssueRelations,
  repoSlug: string,
  issueNumber: number,
  ghToken: string | undefined,
  logger: Logger | undefined,
  execFileAsync: typeof defaultExecFileAsync
): Promise<IssueRelations | undefined> => {
  const result = await fetchRelations(repoSlug, issueNumber, ghToken, logger, execFileAsync);
  if (result.ok) return result.relations;
  // Undefined (not an empty set) keeps a failed read from stripping a directive that may still
  // be true.
  logger?.warn?.(
    'Could not read relationships for %s#%d; importing without them: %s',
    repoSlug,
    issueNumber,
    result.reason
  );
  return undefined;
};

const createBacklogTaskFromIssue = (
  coordinator: ReturnType<typeof resolveCoordinator>,
  repositoryId: string,
  issue: GithubIssue,
  relations: IssueRelations | undefined,
  cascade: CascadeHop[] = []
): BacklogTaskRecord => {
  const body = (issue.body || issue.title).trim();
  return coordinator.queue.createBacklogTask({
    title: `[GH #${issue.number}] ${issue.title.trim()}`,
    prompt: withRelationshipDirective(body, relations, issue.number),
    repositoryId,
    cascade,
    autoCreatePr: true,
    githubIssueNumber: issue.number,
    githubIssueUrl: issue.html_url || issue.url,
    blockedBy: openBlockerNumbers(relations),
    maxAttempts: 2,
  });
};

const BACKLOG_PATCH_FIELDS = [
  'title',
  'prompt',
  'repositoryId',
  'cascade',
  'autoCreatePr',
  'priorityOrder',
  'maxAttempts',
] as const;

const BULK_BACKLOG_MAX_IDS = 200;

const BULK_PAUSE_FROM: readonly BacklogStatus[] = ['pending', 'dispatched'];

const BULK_BACKLOG_ACTIONS = ['pause', 'resume', 'delete'] as const;

type BulkBacklogAction = (typeof BULK_BACKLOG_ACTIONS)[number];

const isBulkBacklogAction = (value: unknown): value is BulkBacklogAction =>
  typeof value === 'string' && (BULK_BACKLOG_ACTIONS as readonly string[]).includes(value);

/** Bulk updates arrived on PATCH; bulk delete is posted, so both verbs reach every action. */
const isBulkBacklogMethod = (method: string): boolean => method === 'PATCH' || method === 'POST';

export const handleBulkBacklogTasks = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (!isBulkBacklogMethod(method)) return methodNotAllowed(res);

  const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
  if (!parsed.ok) return;
  const payload: any = parsed.body;
  if (!isPlainJsonObject(payload)) {
    return sendJson(res, 400, { error: 'Request body must be a JSON object' });
  }

  const action = payload.action;
  if (!isBulkBacklogAction(action)) {
    return sendJson(res, 400, { error: "action must be 'pause', 'resume' or 'delete'" });
  }

  const rawIds = payload.ids;
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return sendJson(res, 400, { error: 'ids must be a non-empty array of backlog task ids' });
  }
  if (rawIds.length > BULK_BACKLOG_MAX_IDS) {
    return sendJson(res, 400, {
      error: `ids accepts at most ${BULK_BACKLOG_MAX_IDS} entries per request`,
    });
  }
  if (rawIds.some((id: unknown) => typeof id !== 'string' || id.trim() === '')) {
    return sendJson(res, 400, { error: 'ids must contain only non-empty strings' });
  }

  const coordinator = resolveCoordinator(options);
  const uniqueIds = new Set<string>(rawIds.map((raw: string) => raw.trim()));
  const skipped: string[] = [];

  if (action === 'delete') {
    const deleted: string[] = [];
    for (const id of uniqueIds) {
      const row = coordinator.queue.getBacklogTask(id);
      if (!row || hasInFlightRun(coordinator, row) || !coordinator.queue.deleteBacklogTask(id)) {
        skipped.push(id);
        continue;
      }
      deleted.push(id);
    }
    return sendJson(res, 200, { deleted: deleted.length, ids: deleted, skipped });
  }

  const targetStatus: BacklogStatus = action === 'pause' ? 'paused' : 'pending';
  const eligibleFrom: readonly BacklogStatus[] = action === 'pause' ? BULK_PAUSE_FROM : ['paused'];

  const items: BacklogTaskRecord[] = [];

  for (const id of uniqueIds) {
    const row = coordinator.queue.getBacklogTask(id);
    if (
      !row ||
      !eligibleFrom.includes(row.status) ||
      (action === 'resume' && hasInFlightRun(coordinator, row))
    ) {
      skipped.push(id);
      continue;
    }
    const updated = coordinator.queue.updateBacklogTask(id, { status: targetStatus });
    if (!updated) {
      skipped.push(id);
      continue;
    }
    items.push(updated);
  }

  return sendJson(res, 200, { updated: items.length, items, skipped });
};

const isTerminalBacklogStatus = (status: BacklogStatus): boolean =>
  status === 'canceled' || isTerminalTaskStatus(status);

// A closed issue must not rewind a row that already settled or is bound to a live run.
const CLOSURE_PRESERVED_STATUSES: ReadonlySet<string> = new Set<string>([
  'dispatched',
  ...FINISHED_BACKLOG_STATUS_VALUES,
]);

interface GithubIssueSyncFailure {
  repositoryId: string;
  reason: string;
}

interface SyncGithubBacklogDeps {
  listOpenIssues?: typeof listOpenIssues;
  listIssueRelations?: typeof listIssueRelations;
  execFileAsync?: typeof defaultExecFileAsync;
}

interface GithubBacklogSyncResult {
  success: boolean;
  importedCount: number;
  canceledCount: number;
  refreshedCount: number;
  label: string;
  failedRepos: string[];
  failures: GithubIssueSyncFailure[];
}

export interface GithubBacklogSyncContext {
  configStore: ConfigStore;
  coordinator: Coordinator;
  logger?: Logger;
}

const githubBacklogSyncInFlight = new WeakMap<
  ConfigStore,
  Map<string, Promise<GithubBacklogSyncResult>>
>();

const runGithubBacklogSync = async (
  ctx: GithubBacklogSyncContext,
  deps?: SyncGithubBacklogDeps,
  targetRepoIds?: readonly string[],
  cascade?: CascadeHop[]
): Promise<GithubBacklogSyncResult> => {
  const config = ctx.configStore.resolveConfig();
  const coordinator = ctx.coordinator;
  const targetLabel = config.githubBacklogLabel || 'agylity';
  const ghToken = config.githubToken?.trim();
  const fetchIssues = deps?.listOpenIssues ?? listOpenIssues;
  const fetchRelations = deps?.listIssueRelations ?? listIssueRelations;
  const execFileAsync = deps?.execFileAsync ?? defaultExecFileAsync;
  const targetIdSet = targetRepoIds ? new Set(targetRepoIds) : null;
  const targetRepos = targetIdSet
    ? config.repositories.filter((repo) => targetIdSet.has(repo.id))
    : config.repositories;

  let importedCount = 0;
  let canceledCount = 0;
  let refreshedCount = 0;
  const failedRepos: string[] = [];
  const failures: GithubIssueSyncFailure[] = [];
  const markFailed = (repositoryId: string, reason: string) => {
    failedRepos.push(repositoryId);
    failures.push({ repositoryId, reason });
  };
  const existingBacklog = coordinator.queue.listBacklogTasks();
  ctx.logger?.debug?.(
    'GitHub backlog sync starting for %d repository(ies) with label "%s"',
    targetRepos.length,
    targetLabel
  );

  for (const repo of targetRepos) {
    const repoSlug = await resolveGithubRepoSlug(repo, execFileAsync);
    if (!repoSlug) {
      ctx.logger?.warn?.(
        'Cannot resolve GitHub owner/repo slug for configured repository %s; skipping backlog sync',
        repo.id
      );
      markFailed(
        repo.id,
        'cannot resolve GitHub owner/repo from repository name, clone URL, or git origin remote'
      );
      continue;
    }

    const listing = await fetchIssues(repoSlug, targetLabel, ghToken, ctx.logger, execFileAsync);
    if (!listing.ok) {
      markFailed(repo.id, listing.reason);
      continue;
    }
    const issues = listing.issues;

    const readRelations = (issueNumber: number) =>
      readIssueRelations(fetchRelations, repoSlug, issueNumber, ghToken, ctx.logger, execFileAsync);

    try {
      for (const issue of issues) {
        if (activeIssueRowExists(coordinator, repo.id, issue.number)) continue;

        const relations = await readRelations(issue.number);

        if (activeIssueRowExists(coordinator, repo.id, issue.number)) continue;

        createBacklogTaskFromIssue(coordinator, repo.id, issue, relations, cascade);
        importedCount++;
      }

      const openNumbers = new Set(issues.map((issue) => issue.number));

      // A pending row still carries the directive and blockers its import rendered, so a blocker
      // that closed since would keep holding the task and telling the agent to wait.
      for (const snapshotRow of existingBacklog) {
        if (snapshotRow.repositoryId !== repo.id || snapshotRow.githubIssueNumber === undefined)
          continue;
        if (snapshotRow.status !== 'pending') continue;
        if (!listing.truncated && !openNumbers.has(snapshotRow.githubIssueNumber)) continue;
        const relations = await readRelations(snapshotRow.githubIssueNumber);
        if (!relations) continue;
        const row = coordinator.queue.getBacklogTask(snapshotRow.id);
        if (!row || row.repositoryId !== repo.id || row.githubIssueNumber === undefined) continue;
        if (!listing.truncated && !openNumbers.has(row.githubIssueNumber)) continue;
        if (row.status !== 'pending' || hasInFlightRun(coordinator, row)) continue;
        const prompt = withRelationshipDirective(row.prompt, relations, row.githubIssueNumber);
        const blockedBy = openBlockerNumbers(relations);
        const blockedChanged =
          blockedBy.length !== row.blockedBy.length ||
          blockedBy.some((num, idx) => num !== row.blockedBy[idx]);
        if (prompt === row.prompt && !blockedChanged) continue;
        if (coordinator.queue.updateBacklogTask(row.id, { prompt, blockedBy })) refreshedCount++;
      }

      if (!listing.truncated) {
        for (const snapshotRow of existingBacklog) {
          if (snapshotRow.repositoryId !== repo.id || snapshotRow.githubIssueNumber === undefined)
            continue;
          if (openNumbers.has(snapshotRow.githubIssueNumber)) continue;
          const row = coordinator.queue.getBacklogTask(snapshotRow.id);
          if (!row || row.repositoryId !== repo.id || row.githubIssueNumber === undefined) continue;
          if (openNumbers.has(row.githubIssueNumber)) continue;
          if (CLOSURE_PRESERVED_STATUSES.has(row.status)) continue;
          if (hasInFlightRun(coordinator, row)) continue;
          coordinator.queue.updateBacklogTask(row.id, {
            status: 'canceled',
            lastError: null,
          });
          canceledCount++;
        }
      }
    } catch (err) {
      const reason = describeError(err);
      ctx.logger?.error?.('Failed to import GitHub backlog for repo %s: %s', repo.id, reason);
      markFailed(repo.id, `import failed: ${reason}`);
    }
  }

  ctx.logger?.debug?.(
    'GitHub backlog sync complete: imported=%d canceled=%d refreshed=%d failedRepos=%d',
    importedCount,
    canceledCount,
    refreshedCount,
    failedRepos.length
  );

  if (importedCount > 0 || canceledCount > 0 || failedRepos.length > 0 || refreshedCount > 0) {
    ctx.logger?.info?.(
      'GitHub backlog sync: imported %d issue(s), canceled %d row(s), refreshed %d prompt(s), failed %d repo(s)',
      importedCount,
      canceledCount,
      refreshedCount,
      failedRepos.length
    );
  }

  return {
    success: failedRepos.length === 0,
    importedCount,
    canceledCount,
    refreshedCount,
    label: targetLabel,
    failedRepos,
    failures,
  };
};

export const syncGithubBacklog = async (
  ctx: GithubBacklogSyncContext,
  deps?: SyncGithubBacklogDeps,
  targetRepoIds?: readonly string[],
  cascade?: CascadeHop[]
): Promise<GithubBacklogSyncResult> => {
  const scopeKey = targetRepoIds ? targetRepoIds.join(',') : '*';
  let inflightMap = githubBacklogSyncInFlight.get(ctx.configStore);
  if (!inflightMap) {
    inflightMap = new Map();
    githubBacklogSyncInFlight.set(ctx.configStore, inflightMap);
  }

  const existing = inflightMap.get(scopeKey);
  if (existing) {
    return existing;
  }

  const run = runGithubBacklogSync(ctx, deps, targetRepoIds, cascade);
  inflightMap.set(scopeKey, run);
  try {
    return await run;
  } finally {
    if (inflightMap.get(scopeKey) === run) {
      inflightMap.delete(scopeKey);
    }
  }
};

const sendSyncResult = (res: http.ServerResponse, result: GithubBacklogSyncResult): void => {
  sendJson(res, 200, {
    success: result.success,
    importedCount: result.importedCount,
    canceledCount: result.canceledCount,
    label: result.label,
    failedRepos: result.failedRepos,
    failures: result.failures,
  });
};

const parseSyncRepoFilter = (
  payload: unknown,
  configuredRepoIds: ReadonlySet<string>
): { ok: true; repositoryIds?: string[] } | { ok: false; error: string } => {
  if (payload === undefined || payload === null) return { ok: true };
  if (!isPlainJsonObject(payload)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const record = payload as Record<string, unknown>;

  const ids: string[] = [];
  if (record.repositoryId !== undefined && record.repositoryId !== null) {
    if (typeof record.repositoryId !== 'string' || record.repositoryId.trim() === '') {
      return { ok: false, error: 'repositoryId must be a non-empty string' };
    }
    ids.push(record.repositoryId.trim());
  }
  if (record.repositoryIds !== undefined && record.repositoryIds !== null) {
    if (!Array.isArray(record.repositoryIds)) {
      return { ok: false, error: 'repositoryIds must be an array of repository IDs' };
    }
    for (const raw of record.repositoryIds) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        return { ok: false, error: 'repositoryIds must contain only non-empty strings' };
      }
      ids.push(raw.trim());
    }
  }

  if (ids.length === 0) return { ok: true };
  const unique = Array.from(new Set(ids)).sort();
  const unknown = unique.filter((id) => !configuredRepoIds.has(id));
  if (unknown.length > 0) {
    return { ok: false, error: `Unknown repository ID(s): ${unknown.join(', ')}` };
  }
  return { ok: true, repositoryIds: unique };
};

export const handleSyncGithubBacklog = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string,
  deps?: SyncGithubBacklogDeps
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  let rawBody: unknown = undefined;
  if (req && typeof req.on === 'function') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'allow', emptyBodyValue: undefined });
    if (!parsed.ok) return;
    rawBody = parsed.body;
  }

  const configuredIds = new Set(options.configStore.resolveConfig().repositories.map((r) => r.id));
  const filter = parseSyncRepoFilter(rawBody, configuredIds);
  if (!filter.ok) {
    return sendJson(res, 400, { error: filter.error });
  }

  let requestedCascade: CascadeHop[] | undefined;
  if (isPlainJsonObject(rawBody)) {
    const rawCascade = (rawBody as Record<string, unknown>).cascade;
    if (rawCascade !== undefined && rawCascade !== null) {
      const cascadeParse = cascadeFromBody(rawCascade, options);
      if (!cascadeParse.ok) {
        return sendJson(res, 400, { error: cascadeParse.error });
      }
      requestedCascade = cascadeParse.cascade;
    }
  }

  const result = await syncGithubBacklog(
    {
      configStore: options.configStore,
      coordinator: resolveCoordinator(options),
      logger: options.logger,
    },
    deps,
    filter.repositoryIds,
    requestedCascade
  );
  return sendSyncResult(res, result);
};

interface ImportGithubIssueDeps {
  getIssue?: typeof getGithubIssue;
  listIssueRelations?: typeof listIssueRelations;
  execFileAsync?: typeof defaultExecFileAsync;
}

export const handleImportGithubIssue = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string,
  deps?: ImportGithubIssueDeps
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
  if (!parsed.ok) return;
  const payload: any = parsed.body;
  if (!isPlainJsonObject(payload)) {
    return sendJson(res, 400, { error: 'Request body must be a JSON object' });
  }

  const repositoryId = typeof payload.repositoryId === 'string' ? payload.repositoryId.trim() : '';
  const issueNumber = payload.issueNumber;
  if (!repositoryId) {
    return sendJson(res, 400, { error: 'repositoryId is required and must be a non-empty string' });
  }
  if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return sendJson(res, 400, { error: 'issueNumber must be a positive integer' });
  }

  const config = options.configStore.resolveConfig();
  const repo = config.repositories.find((entry) => entry.id === repositoryId);
  if (!repo) {
    return sendJson(res, 404, { error: `Unknown repository ID: ${repositoryId}` });
  }

  const execFileAsync = deps?.execFileAsync ?? defaultExecFileAsync;
  const repoSlug = await resolveGithubRepoSlug(repo, execFileAsync);
  if (!repoSlug) {
    return sendJson(res, 400, {
      error: `Repository "${repositoryId}" is not configured with a resolvable GitHub owner/repo slug`,
    });
  }

  const coordinator = resolveCoordinator(options);
  const existing = findActiveIssueRow(coordinator, repo.id, issueNumber);
  if (existing) {
    return sendJson(res, 409, {
      imported: false,
      alreadyExists: true,
      error: `Issue #${issueNumber} is already in the backlog`,
      item: existing,
    });
  }

  const ghToken = config.githubToken?.trim();
  const fetchIssue = deps?.getIssue ?? getGithubIssue;
  const fetchRelations = deps?.listIssueRelations ?? listIssueRelations;

  const result = await fetchIssue(repoSlug, issueNumber, ghToken, options.logger, execFileAsync);
  if (!result.ok) {
    return sendJson(res, result.notFound ? 404 : 502, { error: result.reason });
  }

  const issue = result.issue;
  if (issue.pull_request) {
    return sendJson(res, 400, {
      error: `#${issueNumber} in ${repoSlug} is a pull request, not an issue`,
    });
  }
  if (issue.state !== undefined && issue.state.trim().toLowerCase() !== 'open') {
    return sendJson(res, 409, {
      error: `Issue #${issueNumber} in ${repoSlug} is ${issue.state.trim().toLowerCase()} and cannot be imported`,
    });
  }

  const relations = await readIssueRelations(
    fetchRelations,
    repoSlug,
    issue.number,
    ghToken,
    options.logger,
    execFileAsync
  );

  const raced = findActiveIssueRow(coordinator, repo.id, issue.number);
  if (raced) {
    return sendJson(res, 409, {
      imported: false,
      alreadyExists: true,
      error: `Issue #${issue.number} is already in the backlog`,
      item: raced,
    });
  }

  const item = createBacklogTaskFromIssue(coordinator, repo.id, issue, relations);
  return sendJson(res, 201, {
    imported: true,
    alreadyExists: false,
    item,
  });
};

export const handleBacklogRun = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);
  const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
  if (!parsed.ok) return;
  if (!isPlainJsonObject(parsed.body)) {
    return sendJson(res, 400, { error: 'active must be a boolean' });
  }
  const active = (parsed.body as Record<string, unknown>).active;
  if (typeof active !== 'boolean') {
    return sendJson(res, 400, { error: 'active must be a boolean' });
  }
  const coordinator = resolveCoordinator(options);
  const result = await coordinator.setBacklogRunArmed(active);
  return sendJson(res, 200, result, { 'Cache-Control': 'no-store' });
};
