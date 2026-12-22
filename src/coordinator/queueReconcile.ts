import type {
  RepositoryReconciliationPlan,
  RepositoryReconciliationResult,
} from './repositoryReconcile.js';
import type { QueueContext } from './queueContext.js';
import { listRoutineTasks } from './queueRoutines.js';

// A deleted repository must leave no dangling target: an emptied routine is disabled and a pending
// backlog row on the removed repo is canceled, while a renamed repo rewrites targets to its new id.
export const reconcileRepositoryReferences = (
  ctx: QueueContext,
  plan: RepositoryReconciliationPlan
): RepositoryReconciliationResult => {
  const renamed = new Map(plan.renames.map((rename) => [rename.from.toLowerCase(), rename.to]));
  const removed = new Set(plan.removed.map((id) => id.toLowerCase()));
  const result: RepositoryReconciliationResult = {
    routinesUpdated: 0,
    routinesDisabled: [],
    backlogUpdated: 0,
    backlogCanceled: [],
  };
  if (renamed.size === 0 && removed.size === 0) return result;
  const mapId = (id: string): string | null => {
    const key = id.toLowerCase();
    return removed.has(key) ? null : (renamed.get(key) ?? id);
  };
  const now = new Date().toISOString();

  ctx.inTransaction(() => {
    for (const rt of listRoutineTasks(ctx)) {
      const seen = new Set<string>();
      const nextIds: string[] = [];
      for (const id of rt.repositoryIds) {
        const mapped = mapId(id);
        if (mapped === null) continue;
        const key = mapped.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        nextIds.push(mapped);
      }
      const changed =
        nextIds.length !== rt.repositoryIds.length ||
        nextIds.some((id, index) => id !== rt.repositoryIds[index]);
      if (!changed) continue;
      const primaryId = nextIds[0];
      if (primaryId === undefined) {
        ctx.rawDb
          .prepare(
            `UPDATE routine_tasks
             SET repository_id = '', repository_ids_json = '[]', repo_cursor = 0, enabled = 0, updated_at = ?
             WHERE id = ?`
          )
          .run(now, rt.id);
        result.routinesDisabled.push({
          id: rt.id,
          taskNumber: rt.taskNumber,
          title: rt.title,
        });
      } else {
        ctx.rawDb
          .prepare(
            `UPDATE routine_tasks
             SET repository_id = ?, repository_ids_json = ?, repo_cursor = 0, updated_at = ?
             WHERE id = ?`
          )
          .run(primaryId, JSON.stringify(nextIds), now, rt.id);
      }
      result.routinesUpdated++;
    }

    const backlogRows = ctx.rawDb
      .prepare(
        "SELECT id, task_number, title, repository_id FROM backlog_tasks WHERE status IN ('pending', 'paused', 'dispatched')"
      )
      .all() as Array<Record<string, any>>;
    for (const row of backlogRows) {
      const currentId = String(row.repository_id);
      const mapped = mapId(currentId);
      if (mapped === currentId) continue;
      if (mapped === null) {
        ctx.rawDb
          .prepare(
            "UPDATE backlog_tasks SET status = 'canceled', last_error = ?, updated_at = ? WHERE id = ?"
          )
          .run(`Repository "${currentId}" was removed from configuration`, now, row.id);
        result.backlogCanceled.push({
          id: String(row.id),
          taskNumber: Number(row.task_number || 0),
          title: String(row.title),
        });
      } else {
        ctx.rawDb
          .prepare('UPDATE backlog_tasks SET repository_id = ?, updated_at = ? WHERE id = ?')
          .run(mapped, now, row.id);
        result.backlogUpdated++;
      }
    }
  });
  return result;
};
