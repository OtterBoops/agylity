import {
  DEFAULT_BACKLOG_AUTO_DISPATCH,
  DEFAULT_BACKLOG_CONCURRENCY,
  DEFAULT_BACKLOG_MIN_HEADROOM_PERCENT,
} from '../shared/defaults.js';
import type { PoolGroup, QuotaSnapshot } from '../sentry/models.js';
import {
  BACKLOG_QUEUE_TTL_MS,
  findConfiguredRepository,
  repositoryTarget,
  type CoordinatorCore,
} from './coordinatorSupport.js';
import {
  evaluateModelPreferenceChain,
  poolDispatchEnabled,
  type AgyModelCatalogEntry,
  type CascadeHop,
  type ReasoningEffort,
} from './models.js';
import type { SwarmTask } from './queue.js';

// Later hops stay in the cascade so the runner can fail over at each hop's own effort.
const resolveFallbackCascade = (params: {
  cascade: CascadeHop[];
  selectedModel: string;
  selectedEffort: ReasoningEffort;
  pools: QuotaSnapshot[];
  minHeadroomPercent: number;
  isPoolDispatchEnabled: (poolGroup: PoolGroup) => boolean;
  defaultModel?: string;
  catalog?: readonly AgyModelCatalogEntry[];
}): CascadeHop[] => {
  const hops: CascadeHop[] = [{ model: params.selectedModel, effort: params.selectedEffort }];
  for (const hop of params.cascade) {
    if (hop.model === params.selectedModel) continue;
    const evaluation = evaluateModelPreferenceChain({
      cascade: [hop],
      defaultModel: params.defaultModel,
      pools: params.pools,
      minHeadroomPercent: params.minHeadroomPercent,
      isPoolDispatchEnabled: params.isPoolDispatchEnabled,
      catalog: params.catalog,
    });
    if (!evaluation.allowed || !evaluation.selectedModel) continue;
    if (hops.some((chosen) => chosen.model === evaluation.selectedModel)) continue;
    hops.push({
      model: evaluation.selectedModel,
      effort: evaluation.selectedEffort ?? hop.effort,
    });
  }
  return hops;
};

export const triggerEligibleAutonomousTasks = async (
  core: CoordinatorCore,
  snapshots: QuotaSnapshot[]
): Promise<SwarmTask[]> => {
  if (snapshots.length > 0) {
    core.state.latestSnapshots = snapshots;
    core.state.lastSnapshotAt = Date.now();
  }

  const resolved = core.configStore.resolveConfig();
  if (!resolved.coordinatorEnabled) {
    return [];
  }

  const now = Date.now();
  const quench = core.getAutonomyQuench(now);
  if (quench.quenched) {
    core.log.debug(
      'Autonomous task scheduling quenched (%ds remaining)',
      Math.ceil(quench.remainingMs / 1000)
    );
    return [];
  }

  const spawned: SwarmTask[] = [];
  let activeCount = 0;
  let activeBacklogMeasured = false;
  let pendingBacklogCount: number | undefined;

  const autoDispatchBacklog = resolved.backlogAutoDispatch ?? DEFAULT_BACKLOG_AUTO_DISPATCH;
  const backlogArmed = core.isBacklogRunArmed();

  if (autoDispatchBacklog || backlogArmed) {
    try {
      // The tier gates at spawn and dispenses with the pre-reset window, so claim time only has to
      // enforce the live safety floor. Concurrency is governed by `backlogConcurrency` (single,
      // per_repo, or per_runner) and bounded by online enabled runners (minimum 1 so a task can
      // still be queued before a runner registers).
      const headroomFloor = Math.max(
        resolved.backlogMinHeadroomPercent ?? DEFAULT_BACKLOG_MIN_HEADROOM_PERCENT,
        resolved.minDispatchHeadroomPercent ?? 0
      );
      const dispatchEnabled = (poolGroup: PoolGroup): boolean =>
        poolDispatchEnabled(resolved, poolGroup);
      const concurrencyMode = resolved.backlogConcurrency ?? DEFAULT_BACKLOG_CONCURRENCY;
      const onlineRunners = core.queue.runners
        .listRunners()
        .filter((runner) => runner.enabled && runner.status !== 'offline').length;
      const maxActiveBacklog = concurrencyMode === 'single' ? 1 : Math.max(1, onlineRunners);

      const activeBacklogTasks = core.queue.listActiveBacklogTasks();
      activeCount = activeBacklogTasks.length;
      activeBacklogMeasured = true;
      const activeRepos = new Set(activeBacklogTasks.map((t) => t.repositoryId.toLowerCase()));

      if (activeCount < maxActiveBacklog) {
        const candidates = core.queue.listEligibleBacklogTasks();
        pendingBacklogCount = candidates.length;
        for (const nextBacklog of candidates) {
          if (activeCount >= maxActiveBacklog) {
            core.log.debug(
              'Backlog dispatch paused: %d active task(s) fill the %d-slot limit',
              activeCount,
              maxActiveBacklog
            );
            break;
          }

          if (nextBacklog.blockedBy.length > 0) {
            core.log.debug(
              'Skipping backlog task #%d: blocked by %s',
              nextBacklog.taskNumber,
              nextBacklog.blockedBy.map((num) => `#${num}`).join(', ')
            );
            continue;
          }

          const canonicalRepositoryId =
            findConfiguredRepository(resolved, nextBacklog.repositoryId)?.id ??
            nextBacklog.repositoryId;
          const repoKey = canonicalRepositoryId.toLowerCase();
          if (concurrencyMode === 'per_repo' && activeRepos.has(repoKey)) {
            core.log.debug(
              'Skipping backlog task #%d: %s already has an active backlog task',
              nextBacklog.taskNumber,
              nextBacklog.repositoryId
            );
            continue;
          }

          const effectiveCascade: CascadeHop[] =
            nextBacklog.cascade.length > 0
              ? nextBacklog.cascade
              : [{ model: resolved.defaultDispatchModel, effort: resolved.defaultDispatchEffort }];

          const modelChoice = evaluateModelPreferenceChain({
            cascade: effectiveCascade,
            defaultModel: resolved.defaultDispatchModel,
            pools: snapshots,
            minHeadroomPercent: headroomFloor,
            isPoolDispatchEnabled: dispatchEnabled,
            catalog: core.activeModelCatalog(),
          });

          if (
            !modelChoice.allowed ||
            !modelChoice.selectedModel ||
            modelChoice.selectedEffort === undefined
          ) {
            core.log.debug(
              'Skipping backlog task #%d: %s',
              nextBacklog.taskNumber,
              modelChoice.reason ?? 'no candidate model is dispatchable'
            );
            continue;
          }

          let target;
          try {
            target = repositoryTarget(resolved, canonicalRepositoryId);
          } catch (targetErr) {
            core.log.warn(
              'Skipping backlog task #%d: %s',
              nextBacklog.taskNumber,
              targetErr instanceof Error ? targetErr.message : String(targetErr)
            );
            continue;
          }

          // Ready to run: the spawn already cleared headroom, so a queued backlog task must be
          // claimable by an idle runner and must not wait for a reset window it was never gated on.
          const created = core.queue.spawnBacklogTask(
            {
              repositoryId: canonicalRepositoryId,
              ...target,
              prompt: nextBacklog.prompt,
              title: nextBacklog.title,
              tier: 'backlog',
              originId: nextBacklog.id,
              originNumber: nextBacklog.taskNumber,
              originTitle: nextBacklog.title,
              originIssueNumber: nextBacklog.githubIssueNumber,
              requestedBy: `backlog:${nextBacklog.id}`,
              prPolicy: resolved.prPolicy,
              scheduleMode: 'immediate',
              expiresAt: new Date(now + BACKLOG_QUEUE_TTL_MS).toISOString(),
              cascade: resolveFallbackCascade({
                cascade: effectiveCascade,
                selectedModel: modelChoice.selectedModel,
                selectedEffort: modelChoice.selectedEffort,
                pools: snapshots,
                minHeadroomPercent: headroomFloor,
                isPoolDispatchEnabled: dispatchEnabled,
                defaultModel: resolved.defaultDispatchModel,
                catalog: core.activeModelCatalog(),
              }),
              autoCreatePr: nextBacklog.autoCreatePr,
            },
            { id: nextBacklog.id, attemptCount: nextBacklog.attemptCount + 1 }
          );

          spawned.push(created);
          activeCount += 1;
          activeRepos.add(repoKey);
          core.log.info(
            'Dispatched backlog task #%d ("%s") via model %s (pool=%s, attempt %d/%d)',
            nextBacklog.taskNumber,
            nextBacklog.title,
            modelChoice.selectedModel,
            modelChoice.poolGroup,
            nextBacklog.attemptCount + 1,
            nextBacklog.maxAttempts
          );
        }
      }

      // Auto-disarm manual backlog drain once nothing active or unblocked-eligible remains.
      if (backlogArmed && !autoDispatchBacklog && activeCount === 0) {
        const remainingUnblocked = core.queue
          .listEligibleBacklogTasks()
          .filter((item) => item.blockedBy.length === 0).length;
        if (remainingUnblocked === 0) {
          core.disarmBacklogRun();
          core.log.info('Manual backlog run finished: no eligible pending items remain');
        }
      }
    } catch (backlogErr) {
      core.log.error('Error evaluating backlog tasks: %s', backlogErr);
    }
  }
  const backlogSpawned = spawned.length;

  if (resolved.routinesEnabled !== false) {
    try {
      const routineSpawned = await core.triggerEligibleRoutines(snapshots);
      spawned.push(...routineSpawned);
    } catch (routineErr) {
      core.log.error('Error evaluating routine tasks: %s', routineErr);
    }
  }

  if (core.log.getLevel() === 'debug') {
    core.log.debug(
      'Autonomous evaluation: spawned %d (backlog=%d, routines=%d); active backlog=%d/%s, pending backlog=%d, enabled routines=%d',
      spawned.length,
      backlogSpawned,
      spawned.length - backlogSpawned,
      activeBacklogMeasured ? activeCount : core.queue.countActiveBacklogTasks(),
      resolved.backlogConcurrency ?? DEFAULT_BACKLOG_CONCURRENCY,
      pendingBacklogCount === undefined
        ? core.queue.listEligibleBacklogTasks().length
        : Math.max(0, pendingBacklogCount - backlogSpawned),
      core.queue.listRoutineTasks().filter((routine) => routine.enabled).length
    );
  }

  return spawned;
};
