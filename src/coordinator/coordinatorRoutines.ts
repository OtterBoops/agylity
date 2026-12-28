import type { ResolvedConfig } from '../config/types.js';
import type { QuotaSnapshot } from '../sentry/models.js';
import {
  findConfiguredRepository,
  onResetExpiry,
  preResetExpiry,
  repositoryTarget,
  type CoordinatorCore,
} from './coordinatorSupport.js';
import type { DispatchTaskRequest, DispatchTaskResponse } from './coordinatorDispatch.js';
import {
  calculateEffectiveHeadroomPercent,
  findPoolForGroup,
  poolDispatchEnabled,
  poolHoursUntilReset,
  resolvePoolGroupForModelOrNull,
  resolveReasoningEffortForModel,
  type CascadeHop,
  type RoutineEligibilityStatus,
} from './models.js';
import type { RoutineTaskRecord, SwarmTask, TaskQueue } from './queue.js';
import {
  computeRoutineEligibility as computeRoutineEligibilityFromPolicy,
  orderRoutineCandidates as orderRoutineCandidatesFromPolicy,
  ROUTINE_UNOPENED_CYCLE,
  routineCycleStamp,
  routineLimits as routineLimitsFromPolicy,
  routineMayTriggerAgain as routineMayTriggerAgainFromPolicy,
  routineRepoMayTriggerInCycle,
  routineSpawnTargets,
  type RoutinePolicyDeps,
} from './routinePolicy.js';

const rollingDispatchPlan = (
  core: CoordinatorCore,
  rt: RoutineTaskRecord,
  repositoryId: string,
  defaultBranch: string
):
  | { skip: true }
  | { skip: false; prompt: string; continueBranch?: string; existingPrUrl?: string } => {
  if (rt.prMode !== 'rolling') {
    return { skip: false, prompt: rt.prompt };
  }
  const openPr = core.queue.findOpenTrackedPrForOriginRepo(rt.id, repositoryId);
  const branchName = openPr?.branchName?.trim();
  if (!openPr || !branchName || branchName === 'main' || branchName === 'master') {
    return { skip: false, prompt: rt.prompt };
  }
  if (core.queue.hasActiveTaskForBranch(repositoryId, branchName)) {
    return { skip: true };
  }
  return {
    skip: false,
    prompt: `[Rolling PR: Check \`git log origin/${defaultBranch}..HEAD\` first so you do not repeat prior commits already on this branch.]\n\n${rt.prompt}`,
    continueBranch: branchName,
    existingPrUrl: openPr.prUrl,
  };
};

const routineDeps = (core: CoordinatorCore): RoutinePolicyDeps => ({
  config: { resolveConfig: () => core.configStore.resolveConfig() },
  queue: {
    hasActiveTaskForOrigin: (originId) => core.queue.hasActiveTaskForOrigin(originId),
    getLatestTaskForOrigin: (originId, poolGroup, repositoryId) =>
      core.queue.getLatestTaskForOrigin(originId, poolGroup, repositoryId),
    getTask: (id) => core.queue.getTask(id),
  },
  getActivePools: () => core.getActivePools(),
  resolveDispatchModel: (model, configuredDefault) =>
    core.resolveDispatchModel(model, configuredDefault),
});

/** The routine's own window wins; the global burn window is only a fallback. */
const routineLimits = (
  rt: RoutineTaskRecord,
  resolved: ResolvedConfig
): { triggerHours: number; minHeadroom: number } => routineLimitsFromPolicy(rt, resolved);

const routineMayTriggerAgain = (
  core: CoordinatorCore,
  rt: RoutineTaskRecord,
  poolKey: string,
  resetTime: string
): boolean => routineMayTriggerAgainFromPolicy(rt, poolKey, resetTime, routineDeps(core));

const orderRoutineCandidates = (
  core: CoordinatorCore,
  routines: RoutineTaskRecord[]
): RoutineTaskRecord[] => orderRoutineCandidatesFromPolicy(routines, routineDeps(core));

export const routineEligibility = (
  core: CoordinatorCore,
  rt: RoutineTaskRecord,
  snapshots?: QuotaSnapshot[]
): RoutineEligibilityStatus =>
  computeRoutineEligibilityFromPolicy(rt, snapshots, routineDeps(core));

export const promoteUnopenedRoutineCycles = (
  core: CoordinatorCore,
  snapshots: QuotaSnapshot[]
): void => {
  for (const rt of core.queue.listRoutineTasks()) {
    if (rt.triggerMode !== 'on_reset') continue;
    const cycles = rt.lastTriggeredCycles ?? {};
    const promoted = { ...cycles };
    let firstPromoted: string | undefined;
    for (const [poolKey, stamp] of Object.entries(cycles)) {
      if (stamp !== ROUTINE_UNOPENED_CYCLE) continue;
      const pool = snapshots.find(
        (candidate) =>
          (candidate.poolId || candidate.poolGroup) === poolKey || candidate.poolId === poolKey
      );
      const resetTime = pool?.resetTime;
      if (!resetTime || !Number.isFinite(Date.parse(resetTime))) continue;
      promoted[poolKey] = resetTime;
      firstPromoted ??= resetTime;
    }
    if (firstPromoted === undefined) continue;
    core.queue.updateRoutineTask(rt.id, {
      lastTriggeredCycles: promoted,
      ...(rt.lastTriggeredResetTime === ROUTINE_UNOPENED_CYCLE
        ? { lastTriggeredResetTime: firstPromoted }
        : {}),
    });
  }
};

export const triggerEligibleRoutines = (
  core: CoordinatorCore,
  snapshots: QuotaSnapshot[]
): Promise<SwarmTask[]> => {
  const resolved = core.configStore.resolveConfig();
  if (!resolved.coordinatorEnabled || resolved.routinesEnabled === false) {
    return Promise.resolve([]);
  }

  promoteUnopenedRoutineCycles(core, snapshots);
  const routines = orderRoutineCandidates(
    core,
    core.queue.listRoutineTasks().filter((t) => t.enabled)
  );
  if (routines.length === 0 || snapshots.length === 0) {
    core.log.debug(
      'Routine evaluation skipped: %s',
      routines.length === 0 ? 'no enabled routines' : 'no quota snapshots'
    );
    return Promise.resolve([]);
  }

  const spawned: SwarmTask[] = [];
  const dispatchedPools = new Set<string>();

  for (const rt of routines) {
    if (core.queue.hasActiveTaskForOrigin(rt.id)) {
      continue;
    }

    const { triggerHours, minHeadroom } = routineLimits(rt, resolved);

    const passing: Array<{ hop: CascadeHop; poolGroup: string; pool: QuotaSnapshot }> = [];
    for (const hop of rt.cascade) {
      const concreteModel = core.resolveDispatchModel(hop.model, resolved.defaultDispatchModel);
      const poolGroup = resolvePoolGroupForModelOrNull(concreteModel);
      // An unmapped model must never authorise a dispatch through the fail-open 'gemini' default.
      if (!poolGroup) continue;
      if (!poolDispatchEnabled(resolved, poolGroup)) continue;

      const pool = findPoolForGroup(snapshots, poolGroup);
      if (!pool) continue;

      if (rt.triggerMode === 'on_reset') {
        const cycleStamp = routineCycleStamp(pool, 'on_reset')!;
        const poolKey = pool.poolId || pool.poolGroup;
        if (!routineMayTriggerAgain(core, rt, poolKey, cycleStamp)) continue;

        const headroom = calculateEffectiveHeadroomPercent(pool);
        if (headroom === null || headroom <= 0 || headroom < minHeadroom) {
          core.log.debug(
            'Routine #%d: skipping hop %s on %s (headroom %s below the %d%% floor)',
            rt.taskNumber,
            concreteModel,
            poolGroup,
            headroom === null ? 'unknown' : `${headroom}%`,
            minHeadroom
          );
          continue;
        }

        passing.push({
          hop: {
            model: concreteModel,
            effort: resolveReasoningEffortForModel(concreteModel, hop.effort),
          },
          poolGroup,
          pool,
        });
        continue;
      }

      const resetTime = pool.resetTime;
      const hoursUntilReset = poolHoursUntilReset(pool, Date.now());

      if (!resetTime || hoursUntilReset === null || hoursUntilReset <= 0) {
        if (!resetTime) {
          const key = `${rt.id}:${poolGroup}`;
          if (!core.state.routineNoDeadlineLogged.has(key)) {
            core.state.routineNoDeadlineLogged.add(key);
            core.log.info(
              'Routine #%d is held on %s: the pool reports no reset time, and its window opens on first use',
              rt.taskNumber,
              poolGroup
            );
          }
        } else {
          core.log.debug(
            'Routine #%d: skipping hop %s on %s (no reset window left)',
            rt.taskNumber,
            concreteModel,
            poolGroup
          );
        }
        continue;
      }

      const cycleStamp = routineCycleStamp(pool)!;
      // Looping inside a cycle is allowed, but only after the cycle's previous run succeeded.
      if (!routineMayTriggerAgain(core, rt, pool.poolId || pool.poolGroup, cycleStamp)) {
        continue;
      }

      if (hoursUntilReset > triggerHours) {
        core.log.debug(
          'Routine #%d: skipping hop %s on %s (reset in %sh, outside the %dh window)',
          rt.taskNumber,
          concreteModel,
          poolGroup,
          hoursUntilReset.toFixed(1),
          triggerHours
        );
        continue;
      }

      const headroom = calculateEffectiveHeadroomPercent(pool);
      if (headroom === null || headroom < minHeadroom) {
        core.log.debug(
          'Routine #%d: skipping hop %s on %s (headroom %s below the %d%% floor)',
          rt.taskNumber,
          concreteModel,
          poolGroup,
          headroom === null ? 'unknown' : `${headroom}%`,
          minHeadroom
        );
        continue;
      }

      passing.push({
        hop: {
          model: concreteModel,
          effort: resolveReasoningEffortForModel(concreteModel, hop.effort),
        },
        poolGroup,
        pool,
      });
      core.state.routineNoDeadlineLogged.delete(`${rt.id}:${poolGroup}`);
    }

    const choice = passing.find((candidate) => !dispatchedPools.has(candidate.poolGroup));
    if (!choice) {
      continue;
    }

    const selectedModel = choice.hop.model;
    const targetPool = choice.pool;
    const cascade: CascadeHop[] = [];
    for (const candidate of [choice, ...passing]) {
      if (cascade.some((hop) => hop.model === candidate.hop.model)) continue;
      cascade.push(candidate.hop);
    }

    const headroomPercent = calculateEffectiveHeadroomPercent(targetPool)!;
    if (rt.triggerMode === 'on_reset') {
      core.log.info(
        'Auto-triggering routine task #%d ("%s") for pool %s with model %s (on reset, headroom=%d%%)',
        rt.taskNumber,
        rt.title,
        targetPool.poolGroup,
        selectedModel,
        headroomPercent
      );
    } else {
      core.log.info(
        'Auto-triggering routine task #%d ("%s") for pool %s with model %s (reset in %sh, headroom=%d%%)',
        rt.taskNumber,
        rt.title,
        targetPool.poolGroup,
        selectedModel,
        (targetPool.hoursUntilReset ?? 0).toFixed(1),
        headroomPercent
      );
    }

    const selection = routineSpawnTargets(rt);
    const burnedPoolKey = targetPool.poolId || targetPool.poolGroup;
    const cycleStamp = routineCycleStamp(targetPool, rt.triggerMode)!;
    const policyDeps = routineDeps(core);
    const repositories = selection.repositoryIds.filter(
      (repositoryId) =>
        !core.queue.hasActiveTaskForOriginRepo(rt.id, repositoryId) &&
        (rt.repoStrategy !== 'parallel' ||
          routineRepoMayTriggerInCycle(rt, repositoryId, burnedPoolKey, cycleStamp, policyDeps))
    );
    if (repositories.length === 0) {
      core.log.debug(
        'Routine #%d: every target repository already has an active or settled run for this cycle',
        rt.taskNumber
      );
      continue;
    }

    const tasks: SwarmTask[] = [];
    for (const repositoryId of repositories) {
      let target;
      try {
        target = repositoryTarget(resolved, repositoryId);
      } catch (targetErr) {
        core.log.warn(
          'Skipping routine task #%d on %s: %s',
          rt.taskNumber,
          repositoryId,
          targetErr instanceof Error ? targetErr.message : String(targetErr)
        );
        continue;
      }

      const rolling = rollingDispatchPlan(core, rt, repositoryId, target.defaultBranch);
      if (rolling.skip) {
        core.log.debug(
          'Routine #%d: skipping %s while its rolling PR branch already has an active run',
          rt.taskNumber,
          repositoryId
        );
        continue;
      }

      tasks.push(
        core.queue.enqueue({
          repositoryId,
          ...target,
          prompt: rolling.prompt,
          title: rt.title,
          tier: 'routine',
          originId: rt.id,
          originNumber: rt.taskNumber,
          originTitle: rt.title,
          cascade,
          autoCreatePr: rt.autoCreatePr,
          prPolicy: rt.prPolicy ?? resolved.prPolicy,
          continueBranch: rolling.continueBranch,
          existingPrUrl: rolling.existingPrUrl,
          // The routine's own window and headroom floor already gated this spawn, so the queue must
          // not re-litigate it against the global burn window; the deadline still bounds the wait.
          scheduleMode: 'immediate',
          expiresAt:
            rt.triggerMode === 'on_reset' ? onResetExpiry(targetPool) : preResetExpiry(targetPool),
          requestedBy: `routine:${rt.id}`,
        })
      );
    }

    const firstTask = tasks[0];
    if (firstTask === undefined) continue;
    dispatchedPools.add(choice.poolGroup);

    core.queue.updateRoutineTask(rt.id, {
      lastTriggeredResetTime: cycleStamp,
      lastTriggeredCycles: {
        ...(rt.lastTriggeredCycles ?? {}),
        [burnedPoolKey]: cycleStamp,
      },
      lastTaskId: firstTask.id,
      ...(selection.nextCursor !== rt.repoCursor ? { repoCursor: selection.nextCursor } : {}),
    });

    if (rt.triggerMode !== 'on_reset') {
      void core.burnKick
        .announce({
          label: `Routine #${rt.taskNumber} "${rt.title}"`,
          pool: targetPool,
          models: [selectedModel],
          headroomPercent: calculateEffectiveHeadroomPercent(targetPool),
          triggerHours,
        })
        .catch((kickErr) =>
          core.log.warn('Burn-kick announcement failed for %s: %s', targetPool.poolGroup, kickErr)
        );
    }

    spawned.push(...tasks);
  }

  return Promise.resolve(spawned);
};

export const triggerRoutineRun = async (
  core: CoordinatorCore,
  rt: RoutineTaskRecord,
  dispatch: (req: DispatchTaskRequest) => Promise<DispatchTaskResponse>
): Promise<DispatchTaskResponse> => {
  const resolved = core.configStore.resolveConfig();
  const selection = routineSpawnTargets(rt);
  const repositories = selection.repositoryIds.filter(
    (repositoryId) => !core.queue.hasActiveTaskForOriginRepo(rt.id, repositoryId)
  );
  if (repositories.length === 0) {
    return {
      success: false,
      repo: rt.repositoryId,
      error: `Routine task ${rt.id} already has an active run on every target repository`,
      code: 'ORIGIN_NOT_DISPATCHABLE',
    };
  }

  const results: DispatchTaskResponse[] = [];
  for (const repositoryId of repositories) {
    if (core.queue.hasActiveTaskForOriginRepo(rt.id, repositoryId)) continue;
    const defaultBranch = findConfiguredRepository(resolved, repositoryId)?.defaultBranch || 'main';
    const rolling = rollingDispatchPlan(core, rt, repositoryId, defaultBranch);
    if (rolling.skip) continue;
    results.push(
      await dispatch({
        repositoryId,
        prompt: rolling.prompt,
        title: rt.title,
        tier: 'routine',
        originId: rt.id,
        originNumber: rt.taskNumber,
        originTitle: rt.title,
        cascade: rt.cascade,
        autoCreatePr: rt.autoCreatePr,
        prPolicy: rt.prPolicy ?? resolved.prPolicy,
        continueBranch: rolling.continueBranch,
        existingPrUrl: rolling.existingPrUrl,
        scheduleMode: 'immediate',
        requestedBy: `routine:${rt.id}`,
      })
    );
  }

  const dispatched = results.filter(
    (result): result is DispatchTaskResponse & { taskId: string } =>
      result.success && result.taskId !== undefined
  );
  const primary = dispatched[0] ?? results[0];
  const first = dispatched[0];
  if (first) {
    const patch: Parameters<TaskQueue['updateRoutineTask']>[1] = { lastTaskId: first.taskId };
    const pool = core
      .getActivePools()
      .find(
        (candidate) =>
          candidate.poolGroup === first.poolGroup || candidate.poolId === first.poolGroup
      );
    const cycleStamp = pool ? routineCycleStamp(pool, rt.triggerMode) : undefined;
    if (cycleStamp) {
      // A manual trigger burns the same per-pool cycle stamp the coordinator honours.
      patch.lastTriggeredResetTime = cycleStamp;
      patch.lastTriggeredCycles = {
        ...(rt.lastTriggeredCycles ?? {}),
        [pool!.poolId || pool!.poolGroup]: cycleStamp,
      };
    }
    if (selection.nextCursor !== rt.repoCursor) patch.repoCursor = selection.nextCursor;
    core.queue.updateRoutineTask(rt.id, patch);
  }

  return primary ?? { success: false, repo: rt.repositoryId, error: 'No dispatch was attempted' };
};
