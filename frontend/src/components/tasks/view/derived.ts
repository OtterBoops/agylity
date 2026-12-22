import type { BacklogTaskRecord, SwarmTask } from '../../../types';
import { ACTIVE_TASK_STATUSES } from '../badges';

export const activeRunsFrom = (tasks: SwarmTask[]): SwarmTask[] =>
  tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status));

// A dispatched row whose run is already on screen would render twice, so the run card owns it.
export const linkedRunFor = (
  item: BacklogTaskRecord,
  activeRuns: SwarmTask[]
): SwarmTask | undefined =>
  item.status === 'dispatched'
    ? activeRuns.find((run) => run.originId === item.id || run.id === item.swarmTaskId)
    : undefined;
