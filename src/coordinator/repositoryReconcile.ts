import type { RepositoryEntry } from '../config/env.js';

export interface RepositoryRename {
  from: string;
  to: string;
}

export interface RepositoryReconciliationPlan {
  renames: RepositoryRename[];
  removed: string[];
}

export interface ReconcileReportItem {
  id: string;
  taskNumber: number;
  title: string;
}

export interface RepositoryReconciliationResult {
  routinesUpdated: number;
  routinesDisabled: ReconcileReportItem[];
  backlogUpdated: number;
  backlogCanceled: ReconcileReportItem[];
}

// Matches vanished ids to newly added ids by unchanged path or clone URL; anything unmatched was removed.
export const planRepositoryReconciliation = (
  previous: readonly RepositoryEntry[],
  next: readonly RepositoryEntry[]
): RepositoryReconciliationPlan => {
  const previousIds = new Set(previous.map((repo) => repo.id.toLowerCase()));
  const nextIds = new Set(next.map((repo) => repo.id.toLowerCase()));
  const added = next.filter((repo) => !previousIds.has(repo.id.toLowerCase()));
  const claimed = new Set<string>();
  const renames: RepositoryRename[] = [];
  const removed: string[] = [];
  for (const repo of previous) {
    if (nextIds.has(repo.id.toLowerCase())) continue;
    const match =
      added.find(
        (candidate) =>
          !claimed.has(candidate.id.toLowerCase()) &&
          repo.path !== '' &&
          candidate.path === repo.path
      ) ??
      added.find(
        (candidate) =>
          !claimed.has(candidate.id.toLowerCase()) &&
          Boolean(repo.cloneUrl) &&
          candidate.cloneUrl === repo.cloneUrl
      );
    if (match) {
      claimed.add(match.id.toLowerCase());
      renames.push({ from: repo.id, to: match.id });
    } else {
      removed.push(repo.id);
    }
  }
  return { renames, removed };
};
