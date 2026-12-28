import { z } from 'zod';
import type { TrackedPrRecord } from '../../shared/contracts.js';
import {
  TaskTierSchema,
  TrackedPrCiStateSchema,
  TrackedPrMergeableSchema,
  TrackedPrStateSchema,
} from './common.js';

export const TrackedPrSchema = z.object({
  repositoryId: z.string(),
  prNumber: z.number(),
  prUrl: z.string(),
  branchName: z.string().nullable(),
  headSha: z.string().nullable(),
  originTier: TaskTierSchema.nullable(),
  originId: z.string().nullable(),
  latestTaskId: z.string().nullable(),
  state: TrackedPrStateSchema,
  isDraft: z.boolean(),
  mergeable: TrackedPrMergeableSchema,
  ciState: TrackedPrCiStateSchema,
  failingChecks: z.array(z.string()),
  healAttempts: z.number(),
  lastHealedSha: z.string().nullable(),
  lastAuthorLogin: z.string().nullable(),
  lastPolledAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}) satisfies z.ZodType<TrackedPrRecord>;

export const TrackedPrListQuerySchema = z.object({
  state: TrackedPrStateSchema.optional(),
  repositoryId: z.string().optional(),
  originId: z.string().optional(),
  limit: z.number().optional(),
});

export const TrackedPrListResponseSchema = z.object({
  prs: z.array(TrackedPrSchema),
});

export const TrackedPrRefreshResponseSchema = z.object({
  skipped: z.boolean(),
  reason: z.enum(['coordinator_disabled', 'no_github_token', 'no_open_prs']).optional(),
  pruned: z.number(),
  polled: z.number(),
  healed: z.number(),
  failedRepos: z.array(z.string()),
  prs: z.array(TrackedPrSchema),
});
