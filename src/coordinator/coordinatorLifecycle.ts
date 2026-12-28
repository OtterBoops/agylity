import { GITHUB_WEB_HOSTS, OWNER_REPO_SLUG_RE, parseGithubSlugFromUrl } from '../shared/github.js';
import { notificationKindEnabled } from '../shared/notificationKinds.js';
import { settleBacklogOrigin } from './backlogOrigin.js';
import { isTerminalTaskStatus, modelSupportsEffort, type TaskStatus } from './models.js';
import type { CoordinatorCore } from './coordinatorSupport.js';
import type { BacklogTaskRecord, SwarmRunnerRecord, SwarmTask, TaskStatusPatch } from './queue.js';

// Runners already offline stay silent: the notice reports transitions, not the roster.
const notifyRunnerHealth = (
  core: CoordinatorCore,
  wentOffline: SwarmRunnerRecord[],
  expiredTasks: SwarmTask[]
): void => {
  if (wentOffline.length === 0 && expiredTasks.length === 0) return;
  const kinds = core.configStore.resolveConfig().notificationTypes;
  if (!notificationKindEnabled(kinds, 'runner_health')) return;

  const parts: string[] = [];
  if (wentOffline.length > 0) {
    parts.push(
      `Runner offline: ${wentOffline.map((runner) => runner.name || runner.runnerId).join(', ')}`
    );
  }
  if (expiredTasks.length > 0) {
    parts.push(
      `Expired lease: ${expiredTasks
        .map((task) => `#${task.id}${task.repositoryName ? ` (${task.repositoryName})` : ''}`)
        .join(', ')}`
    );
  }
  void core.notifyInfoBestEffort({
    kind: 'runner_health',
    title: 'Runner health',
    message: parts.join('; '),
  });
};

export const reapStaleClaims = (core: CoordinatorCore): SwarmTask[] => {
  const expiredQueued = core.queue.reapExpiredQueuedTasks();
  if (expiredQueued.length > 0) {
    core.log.info('Reaped %d unclaimed queued task(s) past their deadline', expiredQueued.length);
  }
  const onlineBefore = core.queue.runners
    .listRunners()
    .filter((runner) => runner.status !== 'offline');
  const expiredTasks = core.queue.reapStaleClaims();
  core.reconcileBacklogOrigins();
  let wentOffline: SwarmRunnerRecord[] = [];
  if (onlineBefore.length > 0) {
    const stillOnline = new Set(
      core.queue.runners
        .listRunners()
        .filter((runner) => runner.status !== 'offline')
        .map((runner) => runner.runnerId)
    );
    wentOffline = onlineBefore.filter((runner) => !stillOnline.has(runner.runnerId));
    if (wentOffline.length > 0) {
      core.log.info(
        'Marked %d runner(s) offline after a missed heartbeat: %s',
        wentOffline.length,
        wentOffline.map((runner) => runner.runnerId).join(', ')
      );
    }
  }
  if (expiredTasks.length > 0) {
    core.log.info('Reaped %d expired runner task lease(s)', expiredTasks.length);
    for (const t of expiredTasks) {
      void core.notifyBestEffort({
        taskId: t.id,
        title: t.title,
        tier: t.tier,
        scheduleMode: t.scheduleMode,
        repositoryName: t.repositoryName,
        prompt: t.prompt,
        branchName: t.branchName,
        model: t.model,
        effort: modelSupportsEffort(t.model) ? t.effort : undefined,
        output: t.output,
        requestedBy: t.requestedBy,
        status: 'failed',
        durationMs: t.durationMs,
        createdAt: t.createdAt,
        error: t.error || 'Runner heartbeat lease expired',
      });
    }
    core.bus.emit('task:available');
  }
  notifyRunnerHealth(core, wentOffline, expiredTasks);
  return expiredTasks;
};

const backlogIssueRepoSlug = (
  core: CoordinatorCore,
  origin: BacklogTaskRecord
): string | undefined => {
  if (OWNER_REPO_SLUG_RE.test(origin.repositoryId)) return origin.repositoryId;
  const repo = core.configStore
    .resolveConfig()
    .repositories.find((entry) => entry.id === origin.repositoryId);
  const fromCloneUrl = parseGithubSlugFromUrl(repo?.cloneUrl);
  if (fromCloneUrl) return fromCloneUrl;
  if (!origin.githubIssueUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(origin.githubIssueUrl.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!GITHUB_WEB_HOSTS.has(host)) return undefined;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (
    segments.length !== 4 ||
    segments[2]?.toLowerCase() !== 'issues' ||
    !/^\d+$/.test(segments[3] ?? '') ||
    segments[0] === '.' ||
    segments[0] === '..' ||
    segments[1] === '.' ||
    segments[1] === '..'
  ) {
    return undefined;
  }
  const slug = `${segments[0]}/${segments[1]}`;
  return OWNER_REPO_SLUG_RE.test(slug) ? slug : undefined;
};

const clearBacklogLabelForPr = async (core: CoordinatorCore, originId: string): Promise<void> => {
  const origin = core.queue.getBacklogTask(originId);
  const issueNumber = origin?.githubIssueNumber;
  if (!origin || !issueNumber) return;

  const repoSlug = backlogIssueRepoSlug(core, origin);
  if (!repoSlug) return;

  const resolved = core.configStore.resolveConfig();
  const label = resolved.githubBacklogLabel || 'agylity';
  const outcome = await core.issueLabelRemover({
    repoSlug,
    issueNumber,
    label,
    token: resolved.githubToken,
    logger: core.log,
  });
  if (outcome === 'failed') {
    core.log.warn(
      'Could not remove label "%s" from %s#%d after the PR opened',
      label,
      repoSlug,
      issueNumber
    );
    return;
  }
  core.log.info('Removed label "%s" from %s#%d: a PR covers it now', label, repoSlug, issueNumber);
};

const applyBacklogOutcome = (
  core: CoordinatorCore,
  outcome: {
    originId: string;
    taskId?: string;
    status: TaskStatus;
    claimed: boolean;
    error?: string;
  }
): void => {
  try {
    settleBacklogOrigin(core.queue, outcome, core.log);
  } catch (backlogStatusErr) {
    core.log.error('Error updating backlog task status: %s', backlogStatusErr);
  }
};

export const reconcileBacklogOrigins = (core: CoordinatorCore): number => {
  let settled = 0;
  for (const origin of core.queue.listDispatchedBacklogTasks()) {
    const swarmTask = origin.swarmTaskId ? core.queue.getTask(origin.swarmTaskId) : undefined;
    if (swarmTask && !isTerminalTaskStatus(swarmTask.status)) continue;
    applyBacklogOutcome(core, {
      originId: origin.id,
      taskId: swarmTask?.id,
      status: swarmTask ? swarmTask.status : 'failed',
      claimed: swarmTask ? Boolean(swarmTask.claimedAt) : true,
      error: swarmTask?.error || 'Task ended without a status report',
    });
    if (core.queue.getBacklogTask(origin.id)?.status !== 'dispatched') settled++;
  }
  return settled;
};

export const reportTaskStatus = async (
  core: CoordinatorCore,
  taskId: string,
  patch: TaskStatusPatch & { message?: string }
): Promise<{ task: SwarmTask; applied: boolean } | undefined> => {
  const result = core.queue.updateTaskStatus(taskId, patch);
  if (!result) return undefined;

  const { task: updated, applied } = result;
  if (!applied) return result;

  const statusStep =
    updated.status === 'completed'
      ? 'completed'
      : updated.status === 'no_changes'
        ? 'no_changes'
        : updated.status === 'failed'
          ? 'failed'
          : updated.status === 'aborted'
            ? 'aborted'
            : 'executing';

  const defaultMsg =
    updated.status === 'completed'
      ? ''
      : updated.status === 'no_changes'
        ? `Task ${updated.id} finished with no file changes (${updated.model})`
        : updated.status === 'failed'
          ? `Task ${updated.id} failed: ${updated.error || 'Unknown error'}`
          : `Executing task ${updated.id} on ${updated.repositoryName} (${updated.model})`;

  if (isTerminalTaskStatus(updated.status)) {
    const deliverables = [updated.prUrl, ...(updated.issueUrls ?? [])].filter(Boolean);
    core.log.info(
      'Task %s settled as %s on %s in %ds%s',
      updated.id,
      updated.status,
      updated.repositoryName,
      Math.round(updated.durationMs / 1000),
      deliverables.length > 0 ? ` (${deliverables.join(' ')})` : ''
    );
  }

  if (isTerminalTaskStatus(updated.status) && updated.prUrl) {
    try {
      core.queue.upsertTrackedPrFromTask(updated);
    } catch (trackErr) {
      core.log.warn('Could not track PR for task %s: %s', updated.id, trackErr);
    }
  }

  if (updated.tier === 'backlog' && updated.originId) {
    applyBacklogOutcome(core, {
      originId: updated.originId,
      taskId: updated.id,
      status: updated.status,
      claimed: Boolean(updated.claimedAt),
      error: updated.error,
    });
    if (updated.prUrl && isTerminalTaskStatus(updated.status)) {
      void clearBacklogLabelForPr(core, updated.originId).catch((labelErr) =>
        core.log.warn('Could not clear the backlog label on %s: %s', updated.originId, labelErr)
      );
    }
  }

  const runnerName = updated.runnerId
    ? (core.queue.runners.getRunner(updated.runnerId)?.name ?? updated.runnerId)
    : undefined;

  await core.notifyBestEffort({
    taskId: updated.id,
    status: statusStep,
    title: updated.title,
    tier: updated.tier,
    scheduleMode: updated.scheduleMode,
    repositoryName: updated.repositoryName,
    repositoryPath: updated.repositoryPath,
    cloneUrl: updated.cloneUrl,
    prompt: updated.prompt,
    branchName: updated.branchName,
    prUrl: updated.prUrl,
    originIssueNumber: updated.originIssueNumber,
    issueUrls: updated.issueUrls,
    model: updated.model,
    effort: modelSupportsEffort(updated.model) ? updated.effort : undefined,
    runnerName,
    output: updated.output,
    error: updated.error,
    durationMs: updated.durationMs,
    createdAt: updated.createdAt,
    requestedBy: updated.requestedBy,
    message: patch.message ?? defaultMsg,
  });

  core.bus.emit(`task:updated:${taskId}`, updated);

  if (isTerminalTaskStatus(updated.status) && updated.originId) {
    core.bus.emit('task:available');
  }

  return result;
};
