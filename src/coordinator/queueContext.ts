import type { DatabaseSync } from 'node:sqlite';
import type { RunnerExtensionsBundle } from '../shared/contracts.js';

export type TaskNumberTable = 'swarm_tasks' | 'backlog_tasks' | 'routine_tasks';

export class QueueContext {
  private txDepth = 0;
  public runnerExtensionsBundleCache: RunnerExtensionsBundle | null = null;

  constructor(public readonly rawDb: DatabaseSync) {}

  public invalidateRunnerExtensionsCache(): void {
    this.runnerExtensionsBundleCache = null;
  }

  public inTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try {
        return fn();
      } finally {
        this.txDepth -= 1;
      }
    }
    this.rawDb.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.rawDb.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.rawDb.exec('ROLLBACK');
      } catch {}
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  // The max read and the insert share the caller's write transaction, so two creates cannot collide.
  public nextTaskNumber(table: TaskNumberTable): number {
    const row = this.rawDb.prepare(`SELECT MAX(task_number) as max_num FROM ${table}`).get() as
      { max_num?: number } | undefined;
    return (row?.max_num ?? 0) + 1;
  }
}

export const deleteRowById = (
  rawDb: DatabaseSync,
  table: 'backlog_tasks' | 'routine_tasks' | 'runner_extensions',
  id: string
): boolean => {
  const info = rawDb.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id) as unknown as {
    changes?: number;
  };
  return (info?.changes ?? 0) > 0;
};
