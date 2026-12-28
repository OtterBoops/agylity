import { z } from 'zod';
import {
  CascadeHopSchema,
  PrPolicySchema,
  RoutineEligibilityStateSchema,
  RoutinePrModeSchema,
  RoutineRepoStrategySchema,
  RoutineTriggerModeSchema,
  SuccessSchema,
} from './common.js';
import { CascadeHopRequestSchema, DispatchResultSchema } from './backlog.js';

export const RoutineEligibilityStatusSchema = z.object({
  state: RoutineEligibilityStateSchema,
  label: z.string(),
  detail: z.string(),
});

export const RoutineTaskSchema = z.object({
  id: z.string(),
  taskNumber: z.number(),
  title: z.string(),
  prompt: z.string(),
  /** Still mirrors `repositoryIds[0]` so a single-repo client reads the target it always has. */
  repositoryId: z.string(),
  repositoryIds: z.array(z.string()),
  repoStrategy: RoutineRepoStrategySchema,
  repoCursor: z.number(),
  cascade: z.array(CascadeHopSchema),
  autoCreatePr: z.boolean(),
  prPolicy: PrPolicySchema.optional(),
  prMode: RoutinePrModeSchema,
  enabled: z.boolean(),
  sortOrder: z.number(),
  triggerBeforeResetHours: z.number().nullable(),
  triggerMode: RoutineTriggerModeSchema,
  minHeadroomPercent: z.number().nullable(),
  lastTriggeredResetTime: z.string().optional(),
  lastTriggeredCycles: z.record(z.string(), z.string()),
  lastTaskId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  eligibility: RoutineEligibilityStatusSchema.optional(),
});

export const RoutineListResponseSchema = z.array(RoutineTaskSchema);

export const RoutineCreateRequestSchema = z.object({
  title: z.string(),
  prompt: z.string(),
  /** Legacy single target; `repositoryIds` supersedes it when both are sent. */
  repositoryId: z.string().optional(),
  repositoryIds: z.array(z.string()).optional(),
  repoStrategy: RoutineRepoStrategySchema.optional(),
  cascade: z.array(CascadeHopRequestSchema).optional(),
  autoCreatePr: z.boolean().optional(),
  /** `null` clears the routine's policy and leaves the run to the configured default. */
  prPolicy: PrPolicySchema.nullable().optional(),
  prMode: RoutinePrModeSchema.optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().optional(),
  triggerBeforeResetHours: z.number().nullable().optional(),
  triggerMode: RoutineTriggerModeSchema.optional(),
  minHeadroomPercent: z.number().nullable().optional(),
});

export const RoutinePatchRequestSchema = z.object({
  title: z.string().optional(),
  prompt: z.string().optional(),
  repositoryId: z.string().optional(),
  repositoryIds: z.array(z.string()).optional(),
  repoStrategy: RoutineRepoStrategySchema.optional(),
  cascade: z.array(CascadeHopRequestSchema).optional(),
  autoCreatePr: z.boolean().optional(),
  prPolicy: PrPolicySchema.nullable().optional(),
  prMode: RoutinePrModeSchema.optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().optional(),
  triggerBeforeResetHours: z.number().nullable().optional(),
  triggerMode: RoutineTriggerModeSchema.optional(),
  minHeadroomPercent: z.number().nullable().optional(),
});

export const RoutineDeleteResponseSchema = z.object({
  ...SuccessSchema.shape,
  deleted: z.boolean(),
});

export { DispatchResultSchema as RoutineTriggerResponseSchema };
